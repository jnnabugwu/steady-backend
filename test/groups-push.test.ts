import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { ConfigError } from "../src/config.js";
import type { Push, PushResult } from "../src/groups/apns.js";
import { hashSecret, MEMBER_HEADERS } from "../src/groups/auth.js";
import type { GroupView } from "../src/groups/groups.js";
import type { MemberId } from "../src/groups/ids.js";
import { createMember } from "../src/groups/members.js";
import { localTime } from "../src/groups/push.js";
import {
  handleCreateGroup,
  handleDeleteMember,
  handleInvite,
  handleJoinGroup,
  handleLeaveGroup,
  handleListWaves,
  handlePush,
  handleWave,
} from "../src/handlers/groups.js";
import { makeDeps, TEST_NOW, type TestDeps } from "./helpers/harness.js";
import { createTestDatabase, skipWithoutPostgres, type TestDatabase } from "./helpers/postgres.js";

interface Person {
  id: MemberId;
  secret: string;
}

test("the day and hour somewhere else, across midnight and the clocks changing", () => {
  expect(localTime(new Date("2026-11-02T04:30:00Z"), "America/Chicago")).toEqual({ day: "2026-11-01", hour: 22 });
  expect(localTime(new Date("2026-11-02T06:30:00Z"), "America/Chicago")).toEqual({ day: "2026-11-02", hour: 0 });
  expect(localTime(new Date("2026-07-02T04:30:00Z"), "America/Chicago")).toEqual({ day: "2026-07-01", hour: 23 });
  expect(localTime(new Date("2026-11-02T12:00:00Z"), "Pacific/Kiritimati")).toEqual({ day: "2026-11-03", hour: 2 });
});

describe.skipIf(skipWithoutPostgres)("wave notifications (Postgres)", () => {
  let pg: TestDatabase;
  let deps: TestDeps;
  let sent: Push[];
  /** What Apple answers, by token. */
  let answers: Record<string, PushResult | (() => Promise<PushResult>)>;

  beforeAll(async () => {
    pg = await createTestDatabase();
  });
  afterAll(() => pg?.drop());
  beforeEach(async () => {
    await pg.db.query("truncate members, groups, memberships, invites, stones, waves, reports, bans, left_groups, push_devices");
    sent = [];
    answers = {};
    deps = makeDeps({
      groupsDb: pg.db,
      pusher: {
        send: (push) => {
          sent.push(push);
          const answer = answers[push.token] ?? { kind: "sent" };
          return typeof answer === "function" ? answer() : Promise.resolve(answer);
        },
      },
    });
    // Noon in Chicago.
    deps.clock.now = new Date("2026-11-02T18:00:00Z");
  });

  let people = 0;
  const persons = async (...names: string[]): Promise<Person[]> => {
    const made: Person[] = [];
    for (const name of names) {
      const secret = String(people++).padStart(43, "C");
      made.push({ id: await createMember(pg.db, name, hashSecret(secret), TEST_NOW), secret });
    }
    return made;
  };
  const call = (handler: typeof handlePush, who: Person, body?: unknown, query = "") =>
    handler(
      new Request(`https://proxy.test/api/groups${query}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { [MEMBER_HEADERS.id]: who.id, [MEMBER_HEADERS.secret]: who.secret },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      deps,
    );
  const jsonOf = async <T>(response: Response) => (await response.json()) as T;
  const groupOf = async (owner: Person, ...others: Person[]): Promise<string> => {
    const later = () => (deps.clock.now = new Date(deps.clock.now.getTime() + 1000));
    later();
    const { groupId } = (await jsonOf<{ group: GroupView }>(await call(handleCreateGroup, owner, { name: "Crew" }))).group;
    const { code } = await jsonOf<{ code: string }>(await call(handleInvite, owner, { groupId, on: true }));
    for (const other of others) {
      later();
      expect((await call(handleJoinGroup, other, { code })).status).toBe(200);
    }
    return groupId;
  };
  const tokenOf = (n: number) => n.toString(16).padStart(64, "0");
  const turnOn = async (who: Person, token: string, timeZone = "America/Chicago", environment = "production") =>
    call(handlePush, who, { on: true, token, environment, timeZone });
  const wave = async (from: Person, to: Person, day = "2026-11-02") => {
    expect((await call(handleWave, from, { memberId: to.id, day })).status).toBe(204);
    return deps.logs.at(-1)!;
  };
  const tokens = async () => (await pg.db.query<{ token: string }>("select token from push_devices order by registered_at, token")).rows.map((r) => r.token);

  test("a wave says who it's from and which group to open, and nothing about anyone's week", async () => {
    const [maya, sam] = (await persons("Maya", "Sam")) as [Person, Person];
    const first = await groupOf(sam, maya);
    await groupOf(maya, sam);
    expect((await turnOn(sam, tokenOf(10).toUpperCase())).status).toBe(204);
    expect(await wave(maya, sam)).not.toHaveProperty("alert");
    expect(sent).toEqual([
      {
        token: tokenOf(10),
        environment: "production",
        quiet: false,
        expiresAt: new Date(deps.clock.now.getTime() + 12 * 60 * 60 * 1000),
        payload: {
          aps: { alert: { title: "Maya waved at you", body: "Tap to see your group's week." }, category: "steady.wave", sound: "default" },
          groupId: first,
        },
      },
    ]);
    // The one who waved has none on, so waving back is quiet for everyone.
    expect(await wave(sam, maya)).not.toHaveProperty("alert");
    expect(sent).toHaveLength(1);
  });

  test.each([
    ["line.rooting-for-you", "“Rooting for you”"],
    ["line.glad-youre-here", "“Glad you’re here”"],
    ["sticker.full-cairn", "Sent you a sticker"],
  ])("a wave with %s says %s, and which one isn't in the payload", async (id, body) => {
    const [maya, sam] = (await persons("Maya", "Sam")) as [Person, Person];
    await groupOf(maya, sam);
    await turnOn(sam, tokenOf(1));
    expect((await call(handleWave, maya, { memberId: sam.id, day: "2026-11-02", with: id })).status).toBe(204);
    const { aps } = sent[0]!.payload as { aps: { alert: unknown } };
    expect(aps.alert).toEqual({ title: "Maya waved at you", body });
    expect(JSON.stringify(sent)).not.toContain(id);
  });

  test("at most one a day, whoever waves and whichever group, until it's tomorrow where they are", async () => {
    const [maya, sam, ana] = (await persons("Maya", "Sam", "Ana")) as [Person, Person, Person];
    await groupOf(maya, sam);
    await groupOf(ana, sam);
    await turnOn(sam, tokenOf(1));
    await wave(maya, sam);
    await wave(ana, sam);
    await wave(maya, sam);
    expect(sent).toHaveLength(1);
    // November 3 in UTC, still the 2nd in Chicago.
    deps.clock.now = new Date("2026-11-03T03:00:00Z");
    await wave(ana, sam, "2026-11-03");
    expect(sent).toHaveLength(1);
    deps.clock.now = new Date("2026-11-03T18:00:00Z");
    await wave(maya, sam, "2026-11-03");
    expect(sent).toHaveLength(2);
    // Every wave is there, notified or not.
    expect((await jsonOf<{ waves: unknown[] }>(await call(handleListWaves, sam, undefined, "/waves?day=2026-11-03"))).waves).toHaveLength(2);
  });

  test("two waves at the same moment notify once", async () => {
    const all = await persons("Sam", "Maya", "Ana", "Bo", "Cy");
    const sam = all[0]!;
    await groupOf(sam, ...all.slice(1));
    await turnOn(sam, tokenOf(1));
    await Promise.all(all.slice(1).map((who) => wave(who, sam)));
    expect(sent).toHaveLength(1);
  });

  test.each([
    ["2026-11-02T14:59:00Z", "America/Chicago", true],
    ["2026-11-02T15:00:00Z", "America/Chicago", false],
    ["2026-11-03T02:59:00Z", "America/Chicago", false],
    ["2026-11-03T03:00:00Z", "America/Chicago", true],
    // The same moment is evening in Chicago and the middle of the night in London.
    ["2026-11-03T02:59:00Z", "Europe/London", true],
  ])("%s in %s: quiet is %s", async (now, timeZone, quiet) => {
    const [maya, sam] = (await persons("Maya", "Sam")) as [Person, Person];
    await groupOf(maya, sam);
    await turnOn(sam, tokenOf(1), timeZone);
    deps.clock.now = new Date(now);
    await wave(maya, sam, now.slice(0, 10));
    expect(sent[0]!.quiet).toBe(quiet);
    const { aps } = sent[0]!.payload as { aps: Record<string, unknown> };
    expect([aps["interruption-level"], aps.sound]).toEqual(quiet ? ["passive", undefined] : [undefined, "default"]);
  });

  test("a dead token is forgotten and doesn't use up the day; the other device still gets it", async () => {
    const [maya, sam, ana] = (await persons("Maya", "Sam", "Ana")) as [Person, Person, Person];
    await groupOf(maya, sam, ana);
    await turnOn(sam, tokenOf(1));
    answers[tokenOf(1)] = { kind: "gone" };
    expect(await wave(maya, sam)).not.toHaveProperty("alert");
    expect(await tokens()).toEqual([]);
    await turnOn(sam, tokenOf(1), "America/Chicago", "sandbox");
    await turnOn(sam, tokenOf(2));
    expect(await wave(ana, sam)).not.toHaveProperty("alert");
    expect(sent.slice(1).map((p) => p.token).sort()).toEqual([tokenOf(1), tokenOf(2)]);
    expect(await tokens()).toEqual([tokenOf(2)]);
  });

  test("a token the app sent again while Apple was answering is kept", async () => {
    const [maya, sam] = (await persons("Maya", "Sam")) as [Person, Person];
    await groupOf(maya, sam);
    await turnOn(sam, tokenOf(1));
    answers[tokenOf(1)] = async () => {
      deps.clock.now = new Date(deps.clock.now.getTime() + 1);
      await turnOn(sam, tokenOf(1));
      return { kind: "gone" };
    };
    await call(handleWave, maya, { memberId: sam.id, day: "2026-11-02" });
    expect(await tokens()).toEqual([tokenOf(1)]);
  });

  test("a failure never fails the wave; the log says why, and only a certain one lets the next wave try", async () => {
    const [maya, sam, ana, bo] = (await persons("Maya", "Sam", "Ana", "Bo")) as [Person, Person, Person, Person];
    await groupOf(maya, sam, ana, bo);
    await turnOn(sam, tokenOf(1));
    answers[tokenOf(1)] = { kind: "refused", reason: "apns_403_InvalidProviderToken" };
    expect(await wave(maya, sam)).toMatchObject({ status: 204, alert: "wave_not_pushed", reason: "apns_403_InvalidProviderToken" });
    answers[tokenOf(1)] = { kind: "unknown", reason: "apns_no_answer" };
    expect(await wave(ana, sam)).toMatchObject({ status: 204, alert: "wave_not_pushed", reason: "apns_no_answer" });
    // That one may have arrived.
    await wave(bo, sam);
    expect(sent).toHaveLength(2);
    expect(await tokens()).toEqual([tokenOf(1)]);
    expect((await pg.db.query("select 1 from waves")).rowCount).toBe(3);
  });

  test("without a key, or with an unusable one, waves work and the log says so only when someone would have been told", async () => {
    const [maya, sam] = (await persons("Maya", "Sam")) as [Person, Person];
    await groupOf(maya, sam);
    deps.pusher = () => null;
    expect(await wave(maya, sam)).not.toHaveProperty("alert");
    await turnOn(sam, tokenOf(1));
    await pg.db.query("delete from waves");
    expect(await wave(maya, sam)).toMatchObject({ alert: "wave_not_pushed", reason: "not_configured" });
    deps.pusher = () => {
      throw new ConfigError("APNS_KEY isn't an Apple push key");
    };
    await pg.db.query("delete from waves");
    expect(await wave(maya, sam)).toMatchObject({ status: 204, alert: "wave_not_pushed", reason: "config" });
  });

  test("a token goes when it's turned off, the last group is left, or the data is deleted, and only by its owner", async () => {
    const [maya, sam, ana] = (await persons("Maya", "Sam", "Ana")) as [Person, Person, Person];
    expect((await turnOn(maya, tokenOf(1))).status).toBe(404);
    const [one, two] = [await groupOf(maya, sam, ana), await groupOf(maya, sam, ana)];
    for (const [i, who] of [maya, sam, ana].entries()) await turnOn(who, tokenOf(i + 1));
    await call(handlePush, sam, { on: false, token: tokenOf(1) });
    expect(await tokens()).toHaveLength(3);
    expect((await call(handlePush, maya, { on: false, token: tokenOf(1) })).status).toBe(204);
    await call(handleLeaveGroup, sam, { groupId: one });
    expect(await tokens()).toEqual([tokenOf(2), tokenOf(3)]);
    await call(handleLeaveGroup, sam, { groupId: two });
    expect(await tokens()).toEqual([tokenOf(3)]);
    await call(handleDeleteMember, ana);
    expect(await tokens()).toEqual([]);
  });

  test("the same phone as a new member takes its token along, and only the 5 newest devices are kept", async () => {
    const [maya, sam, ana] = (await persons("Maya", "Sam", "Ana")) as [Person, Person, Person];
    await groupOf(maya, sam, ana);
    await turnOn(sam, tokenOf(1));
    await turnOn(ana, tokenOf(1));
    await wave(maya, sam);
    expect(sent).toHaveLength(0);
    for (let i = 2; i <= 6; i++) {
      deps.clock.now = new Date(deps.clock.now.getTime() + 1000);
      await turnOn(ana, tokenOf(i));
    }
    expect(await tokens()).toEqual([2, 3, 4, 5, 6].map(tokenOf));
  });

  test("anything malformed is refused, and nothing about a token, name or group reaches the log", async () => {
    const [maya, sam] = (await persons("Maya", "Sam")) as [Person, Person];
    const groupId = await groupOf(maya, sam);
    const good = { on: true, token: tokenOf(1), environment: "production", timeZone: "America/Chicago" };
    for (const change of [{ token: "zz".repeat(32) }, { token: "ab" }, { environment: "test" }, { timeZone: "Mars/Base" }, { timeZone: "" }, { name: "x" }, { on: false }]) {
      expect((await call(handlePush, sam, { ...good, ...change })).status, JSON.stringify(change)).toBe(400);
    }
    expect(await tokens()).toEqual([]);
    await call(handlePush, sam, good);
    await wave(maya, sam);
    const lines = JSON.stringify(deps.logs);
    for (const secret of [tokenOf(1), "Maya", "Sam", "Chicago", groupId, sam.id, "waved at"]) expect(lines).not.toContain(secret);
  });
});
