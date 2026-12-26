import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { Deps } from "../src/deps.js";
import { MEMBER_HEADERS, hashSecret } from "../src/groups/auth.js";
import { cleanUp } from "../src/groups/clean-up.js";
import { checkWeek, checkWeekDays, isTodaySomewhere, oldestKept } from "../src/groups/days.js";
import type { GroupView } from "../src/groups/groups.js";
import type { MemberId } from "../src/groups/ids.js";
import { createMember } from "../src/groups/members.js";
import type { ReportNotice, ReportNotifier } from "../src/groups/reports.js";
import type { MemberWeek } from "../src/groups/stones.js";
import { WAVE_EXTRAS } from "../src/groups/wave-extras.js";
import {
  handleCleanUp,
  handleCreateGroup,
  handleInvite,
  handleJoinGroup,
  handleLeaveGroup,
  handleLeftSeen,
  handleListGroups,
  handleListWaves,
  handleReadWeek,
  handleRemoveFromGroup,
  handleReport,
  handleSendStones,
  handleWave,
} from "../src/handlers/groups.js";
import { makeDeps, TEST_NOW, type TestDeps } from "./helpers/harness.js";
import { createTestDatabase, skipWithoutPostgres, type TestDatabase } from "./helpers/postgres.js";

interface Person {
  id: MemberId;
  secret: string;
}
type Handler = (request: Request, deps: Deps) => Promise<Response>;

/** Monday November 2, noon UTC. This week is October 30 to November 5. */
const TODAY = "2026-11-02";
const FRIDAY = "2026-10-30";
const NOBODY = "00000000-0000-4000-8000-000000000000";

describe("days", () => {
  test("a week starts on a Friday, isn't in the future anywhere, and is within what's kept", () => {
    const now = TEST_NOW;
    expect(checkWeek(FRIDAY, now)).toBeNull();
    expect(checkWeek("2026-10-29", now)).toBe("not_a_friday");
    expect(checkWeek("2026-11-06", now)).toBe("future");
    expect(oldestKept(now)).toBe("2026-09-07");
    expect(checkWeek("2026-09-11", now)).toBeNull();
    expect(checkWeek("2026-09-04", now)).toBe("too_old");
    // Exactly 8 weeks old is kept; a day later it isn't.
    expect(checkWeek("2026-09-04", new Date("2026-10-30T23:59:59Z"))).toBeNull();
    expect(checkWeek("2026-09-04", new Date("2026-10-31T00:00:00Z"))).toBe("too_old");
  });

  test("tomorrow counts as soon as it's tomorrow 14 hours ahead, and not a minute before", () => {
    const early = new Date("2026-11-02T09:59:00Z");
    const later = new Date("2026-11-02T10:00:00Z");
    expect(checkWeekDays(FRIDAY, ["2026-11-03"], early)).toBe("future");
    expect(checkWeekDays(FRIDAY, ["2026-11-03"], later)).toBeNull();
    expect(checkWeekDays(FRIDAY, ["2026-11-04"], later)).toBe("future");
    expect(checkWeekDays(FRIDAY, ["2026-10-29"], later)).toBe("outside_week");
    expect(checkWeekDays("2026-10-23", [FRIDAY], later)).toBe("outside_week");
    // Yesterday is still today 12 hours behind, until noon UTC.
    expect(["2026-11-01", TODAY, "2026-11-03"].map((day) => isTodaySomewhere(day, later))).toEqual([true, true, true]);
    expect(isTodaySomewhere("2026-11-01", TEST_NOW)).toBe(false);
  });
});

describe.skipIf(skipWithoutPostgres)("stones, waves, reports and the clean-up (Postgres)", () => {
  let pg: TestDatabase;
  let deps: TestDeps;

  beforeAll(async () => {
    pg = await createTestDatabase();
  });
  afterAll(() => pg?.drop());
  beforeEach(async () => {
    await pg.db.query("truncate members, groups, memberships, invites, stones, waves, reports, bans, left_groups, push_devices");
    deps = makeDeps({ groupsDb: pg.db });
  });

  let people = 0;
  const persons = async (...names: string[]): Promise<Person[]> => {
    const made: Person[] = [];
    for (const name of names) {
      const secret = String(people++).padStart(43, "A");
      made.push({ id: await createMember(pg.db, name, hashSecret(secret), deps.now()), secret });
    }
    return made;
  };
  const two = async () => (await persons("Maya", "Sam")) as [Person, Person];
  const three = async () => (await persons("Maya", "Sam", "Ana")) as [Person, Person, Person];
  const call = (handler: Handler, who: Person, body?: unknown, on: TestDeps = deps, query = "") =>
    handler(
      new Request(`https://proxy.test/api/groups${query}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { [MEMBER_HEADERS.id]: who.id, [MEMBER_HEADERS.secret]: who.secret },
        ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
      }),
      on,
    );
  const errorOf = async (response: Response) => ({ status: response.status, ...((await response.json()) as { error: Record<string, unknown> }).error });
  const jsonOf = async <T>(response: Response): Promise<T> => {
    expect(response.status, await response.clone().text()).toBeLessThan(300);
    return (await response.json()) as T;
  };
  const at = (when: string) => {
    deps.clock.now = new Date(when);
  };
  const start = async (who: Person, name = "Crew") => (await jsonOf<{ group: GroupView }>(await call(handleCreateGroup, who, { name }))).group.groupId;
  const join = async (owner: Person, groupId: string, ...others: Person[]) => {
    const { code } = await jsonOf<{ code: string }>(await call(handleInvite, owner, { groupId, on: true }));
    for (const other of others) {
      deps.clock.now = new Date(deps.clock.now.getTime() + 1000);
      await jsonOf(await call(handleJoinGroup, other, { code }));
    }
  };
  /** A group they've all been in since the start of October, longest-standing first. */
  const oldGroup = async (...all: Person[]) => {
    const groupId = await start(all[0]!);
    await join(all[0]!, groupId, ...all.slice(1));
    await pg.db.query("update memberships set joined_at = joined_at - interval '31 days' where group_id = $1", [groupId]);
    deps.clock.now = TEST_NOW;
    return groupId;
  };
  const send = (who: Person, days: Record<string, string>, week = FRIDAY) => call(handleSendStones, who, { start: week, days });
  const read = async (who: Person, groupId: string, week = FRIDAY) =>
    (await jsonOf<{ start: string; members: MemberWeek[] }>(await call(handleReadWeek, who, { groupId, start: week }))).members;
  const daysOf = (members: MemberWeek[], who: Person) => members.find((m) => m.memberId === who.id)?.days;
  const wave = (from: Person, to: { id: string }, day = TODAY, extra: Record<string, unknown> = {}) =>
    call(handleWave, from, { memberId: to.id, day, ...extra });
  const waves = async (who: Person, day = TODAY) =>
    (await jsonOf<{ waves: unknown[] }>(await call(handleListWaves, who, undefined, deps, `/waves?day=${day}`))).waves;
  const list = async (who: Person) => jsonOf<{ groups: GroupView[]; leftGroups?: unknown[] }>(await call(handleListGroups, who));
  const stored = async (who: Person) =>
    (await pg.db.query<{ day: string; state: string }>("select day::text, state from stones where member_id = $1 order by day", [who.id])).rows.map((r) => `${r.day} ${r.state}`);
  const count = async (table: string): Promise<number> => (await pg.db.query<{ n: number }>(`select count(*)::int as n from ${table}`)).rows[0]!.n;
  const seen = (who: Person, day: string) => pg.db.query("update members set last_seen_on = $2 where id = $1", [who.id, day]);

  /** Not from inside a transaction: Postgres shows one the same activity until it ends. */
  const waitingForLock = (queries: number) =>
    expect
      .poll(async () => (await pg.db.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rowCount)
      .toBe(queries);

  /**
   * Forces an overlap: another transaction does `held`, `work` starts and has
   * to wait for it (`waiting` queries at once), then the other commits.
   */
  const during = async <T>(held: [sql: string, values: unknown[]][], work: () => Promise<T>, waiting = 1): Promise<T> => {
    const other = await pg.db.connect();
    try {
      await other.query("begin");
      for (const [sql, values] of held) await other.query(sql, values);
      const working = work();
      await waitingForLock(waiting);
      await other.query("commit");
      return await working;
    } finally {
      other.release(true); // closed, so a failed test doesn't keep its locks
    }
  };
  const holdMember = (who: Person): [string, unknown[]] => ["select 1 from members where id = $1 for update", [who.id]];

  describe("sending a week", () => {
    test("replaces that week and no other: the same again changes nothing, and a cleared day loses its stone", async () => {
      const [maya, sam] = await two();
      const groupId = await oldGroup(maya, sam);
      expect((await send(maya, { "2026-10-29": "logged" }, "2026-10-23")).status).toBe(204);
      expect((await send(sam, { [TODAY]: "logged" })).status).toBe(204);
      const week = { [FRIDAY]: "logged", "2026-10-31": "partial", [TODAY]: "logged" };
      for (let i = 0; i < 2; i++) {
        expect((await send(maya, week)).status).toBe(204);
        expect(await stored(maya)).toEqual(["2026-10-29 logged", "2026-10-30 logged", "2026-10-31 partial", "2026-11-02 logged"]);
      }
      expect((await send(maya, { [FRIDAY]: "partial", [TODAY]: "logged" })).status).toBe(204);
      expect(daysOf(await read(sam, groupId), maya)).toEqual({ [FRIDAY]: "partial", [TODAY]: "logged" });
      expect((await send(maya, {})).status).toBe(204);
      expect(await stored(maya)).toEqual(["2026-10-29 logged"]);
      expect(await stored(sam)).toEqual(["2026-11-02 logged"]);
    });

    test("refuses skipped, anything extra, other days and weeks not kept, and changes nothing", async () => {
      const [maya, sam] = await two();
      await oldGroup(maya, sam);
      await send(maya, { [FRIDAY]: "logged" });
      const refused: [string, unknown][] = [
        ["schema", { start: FRIDAY, days: { [FRIDAY]: "partial", [TODAY]: "skipped" } }],
        ["schema", { start: FRIDAY, days: { [TODAY]: null } }],
        ["schema", { start: FRIDAY, days: { [TODAY]: { state: "logged", calories: 1 } } }],
        ["schema", { start: FRIDAY, days: { steps: "logged" } }],
        ["schema", { start: FRIDAY, days: {}, promise: "x" }],
        ["schema", { start: FRIDAY, days: {}, wholeWeek: false }],
        ["schema", { start: "2026-02-30", days: {} }],
        ["schema", { start: FRIDAY }],
        ["not_a_friday", { start: TODAY, days: {} }],
        ["outside_week", { start: FRIDAY, days: { "2026-10-29": "logged" } }],
        ["future", { start: FRIDAY, days: { "2026-11-04": "logged" } }],
        ["future", { start: "2026-11-06", days: {} }],
        ["too_old", { start: "2026-09-04", days: {} }],
      ];
      for (const [reason, body] of refused) {
        expect(await errorOf(await call(handleSendStones, maya, body)), JSON.stringify(body)).toEqual({ status: 400, code: "bad_request" });
        expect(deps.logs.at(-1)).toMatchObject({ route: "groups.stones", reason });
      }
      expect(await stored(maya)).toEqual(["2026-10-30 logged"]);
    });

    test("someone in no group can't leave stones behind", async () => {
      const [maya] = await two();
      expect(await errorOf(await send(maya, { [TODAY]: "logged" }))).toEqual({ status: 404, code: "group_not_found" });
      expect(await count("stones")).toBe(0);
    });

    test("two phones sending at once take turns: no error, and the week is one of the two", async () => {
      const [maya, sam] = await two();
      await oldGroup(maya, sam);
      // The other phone has its week in, and hasn't committed.
      const sent = await during(
        [holdMember(maya), ["insert into stones values ($1, $2, 'partial'), ($1, $3, 'partial')", [maya.id, FRIDAY, TODAY]]],
        () => send(maya, { [TODAY]: "logged" }),
      );
      expect(sent.status).toBe(204);
      expect(await stored(maya)).toEqual(["2026-11-02 logged"]);
    });

    test("a week that arrives while they leave their last group isn't kept", async () => {
      const [maya, sam] = await two();
      await oldGroup(maya, sam);
      const sent = await during([holdMember(sam), ["delete from memberships where member_id = $1", [sam.id]]], () => send(sam, { [TODAY]: "logged" }));
      expect(sent.status).toBe(404);
      expect(await count("stones")).toBe(0);
    });

    test("leaving the last group deletes stones and waves", async () => {
      const [maya, sam] = await two();
      const groupId = await oldGroup(maya, sam);
      await send(sam, { [TODAY]: "logged" });
      await wave(sam, maya);
      await wave(maya, sam);
      expect((await call(handleLeaveGroup, sam, { groupId })).status).toBe(204);
      expect([await count("stones"), await count("waves")]).toEqual([0, 0]);
    });
  });

  describe("reading a group's week", () => {
    test("everyone's name and stones, longest-standing first, and only for people in it", async () => {
      const [maya, sam, ana] = await three();
      const groupId = await oldGroup(maya, sam);
      await send(sam, { [FRIDAY]: "logged", [TODAY]: "partial" });
      expect(await jsonOf(await call(handleReadWeek, maya, { groupId, start: FRIDAY }))).toEqual({
        start: FRIDAY,
        members: [
          { memberId: maya.id, name: "Maya", days: {} },
          { memberId: sam.id, name: "Sam", days: { [FRIDAY]: "logged", [TODAY]: "partial" } },
        ],
      });
      for (const id of [groupId, NOBODY]) {
        expect(await errorOf(await call(handleReadWeek, ana, { groupId: id, start: FRIDAY }))).toEqual({ status: 404, code: "group_not_found" });
      }
      for (const week of [TODAY, "2026-11-06", "2026-09-04"]) {
        expect((await call(handleReadWeek, maya, { groupId, start: week })).status).toBe(400);
      }
    });

    test("nobody sees a day from before someone joined that group, though another group can", async () => {
      const [maya, sam, ana] = await three();
      const old = await oldGroup(sam, ana);
      const crew = await oldGroup(maya, ana);
      await send(sam, { [FRIDAY]: "logged", "2026-10-31": "logged", "2026-11-01": "partial", [TODAY]: "logged" });
      at("2026-11-01T09:00:00Z"); // still November 1 in every time zone ahead
      await join(maya, crew, sam);
      deps.clock.now = TEST_NOW;
      for (const who of [maya, ana, sam]) {
        expect(daysOf(await read(who, crew), sam)).toEqual({ "2026-11-01": "partial", [TODAY]: "logged" });
      }
      expect(Object.keys(daysOf(await read(ana, old), sam)!)).toHaveLength(4);
      // Back after leaving: from the new day, not the first one.
      await call(handleLeaveGroup, sam, { groupId: crew });
      at("2026-11-02T09:00:00Z");
      await join(maya, crew, sam);
      expect(daysOf(await read(maya, crew), sam)).toEqual({ [TODAY]: "logged" });
    });

    test.each([
      // Where they join, that moment in UTC, their own joining day, the first day shown.
      ["Kiritimati (UTC+14), just after midnight", "2026-10-31T10:01:00Z", "2026-11-01", "2026-11-01"],
      ["Auckland (UTC+13), in the morning", "2026-10-31T20:00:00Z", "2026-11-01", "2026-11-01"],
      ["London, in the morning", "2026-11-01T09:59:00Z", "2026-11-01", "2026-11-01"],
      ["New York, in the evening", "2026-11-01T01:00:00Z", "2026-10-31", "2026-11-01"],
      ["Baker Island (UTC-12), just before midnight", "2026-11-01T11:59:00Z", "2026-10-31", "2026-11-02"],
    ])("joining in %s never shows the day before", async (_where, joined, ownDay, first) => {
      const [maya, sam] = await two();
      const groupId = await oldGroup(maya);
      await join(maya, groupId, sam);
      await pg.db.query("update memberships set joined_at = $2 where member_id = $1", [sam.id, joined]);
      await send(sam, Object.fromEntries([FRIDAY, "2026-10-31", "2026-11-01", TODAY].map((day) => [day, "logged"])));
      const shown = Object.keys(daysOf(await read(maya, groupId), sam)!);
      expect(shown[0]).toBe(first);
      expect(first >= ownDay).toBe(true);
    });

    test.each([
      // Where they join, that moment in UTC, the date there.
      ["Chicago, in the evening", "2026-11-01T02:00:00Z", "2026-10-31"],
      ["Honolulu, just before midnight", "2026-11-01T09:59:00Z", "2026-10-31"],
      ["New York, in the morning", "2026-10-31T13:00:00Z", "2026-10-31"],
      ["Kiritimati (UTC+14), just after midnight", "2026-10-31T10:01:00Z", "2026-11-01"],
    ])("the app's date shows the joining day itself, and nothing before: %s", async (_where, joined, today) => {
      const [maya, sam] = await two();
      at(joined);
      const { group } = await jsonOf<{ group: GroupView }>(await call(handleCreateGroup, maya, { name: "Crew", today }));
      const { code } = await jsonOf<{ code: string }>(await call(handleInvite, maya, { groupId: group.groupId, on: true }));
      await jsonOf(await call(handleJoinGroup, sam, { code, today }));
      deps.clock.now = TEST_NOW;
      const all = [FRIDAY, "2026-10-31", "2026-11-01", TODAY];
      for (const who of [maya, sam]) await send(who, Object.fromEntries(all.map((day) => [day, "logged"])));
      // Joining again while in it doesn't move the day.
      await jsonOf(await call(handleJoinGroup, sam, { code, today: TODAY }));
      const members = await read(maya, group.groupId);
      for (const who of [maya, sam]) expect(Object.keys(daysOf(members, who)!)).toEqual(all.filter((day) => day >= today));
    });

    test.each([
      // The day they join. All in the week of October 23 to 29.
      ["a Friday", "2026-10-23"],
      ["a Tuesday", "2026-10-27"],
      ["a Thursday", "2026-10-29"],
    ])("once they've agreed to the whole week, it shows from its Friday, never the week before: joining on %s", async (_day, today) => {
      const [maya, sam, ana] = await three();
      const old = await oldGroup(sam, ana);
      const crew = await oldGroup(maya, ana);
      const { code } = await jsonOf<{ code: string }>(await call(handleInvite, maya, { groupId: crew, on: true }));
      at(`${today}T12:00:00Z`);
      await jsonOf(await call(handleJoinGroup, sam, { code, today }));
      deps.clock.now = TEST_NOW;
      const before = { "2026-10-16": "logged", "2026-10-22": "partial" };
      const joining = { "2026-10-23": "logged", "2026-10-26": "partial", "2026-10-29": "logged" };
      expect((await send(sam, before, "2026-10-16")).status).toBe(204);
      expect((await send(sam, joining, "2026-10-23")).status).toBe(204);
      // Ana is in both groups.
      const shown = async (week: string, groupId = crew) => daysOf(await read(ana, groupId, week), sam);

      // Not agreed: only from the day they joined.
      expect(await shown("2026-10-23")).toEqual(Object.fromEntries(Object.entries(joining).filter(([day]) => day >= today)));

      expect((await call(handleSendStones, sam, { start: FRIDAY, days: { [TODAY]: "logged" }, wholeWeek: true })).status).toBe(204);
      // Another iPhone of theirs, still on the old app, sends without it.
      expect((await send(sam, { [TODAY]: "partial" })).status).toBe(204);
      expect(await shown("2026-10-23")).toEqual(joining);
      expect(await shown("2026-10-16")).toEqual({});
      expect(await shown(FRIDAY)).toEqual({ [TODAY]: "partial" });
      expect(await shown("2026-10-16", old)).toEqual(before);
    });

    test("one person agreeing changes nothing about anyone else's stones", async () => {
      const [maya, sam] = await two();
      const { group } = await jsonOf<{ group: GroupView }>(await call(handleCreateGroup, maya, { name: "Crew", today: TODAY }));
      const { code } = await jsonOf<{ code: string }>(await call(handleInvite, maya, { groupId: group.groupId, on: true }));
      await jsonOf(await call(handleJoinGroup, sam, { code, today: TODAY }));
      const days = { [FRIDAY]: "logged", [TODAY]: "logged" };
      await call(handleSendStones, maya, { start: FRIDAY, days, wholeWeek: true });
      await send(sam, days);
      const members = await read(sam, group.groupId);
      expect(daysOf(members, maya)).toEqual(days);
      expect(daysOf(members, sam)).toEqual({ [TODAY]: "logged" });
    });

    test("a date it isn't anywhere is refused, and nobody joins", async () => {
      const [maya, sam] = await two();
      const groupId = await oldGroup(maya);
      const { code } = await jsonOf<{ code: string }>(await call(handleInvite, maya, { groupId, on: true }));
      for (const today of ["2026-11-01", "2026-11-04", "2020-01-01", "today", null]) {
        expect((await call(handleJoinGroup, sam, { code, today })).status).toBe(400);
        expect((await call(handleCreateGroup, sam, { name: "Crew", today })).status).toBe(400);
      }
      expect(await count("memberships")).toBe(1);
    });
  });

  describe("waves", () => {
    test("one a day from one person to another, though they share two groups", async () => {
      const [maya, sam, ana] = await three();
      const crew = await oldGroup(maya, sam);
      const other = await oldGroup(sam, maya, ana);
      for (let i = 0; i < 2; i++) expect((await wave(maya, sam)).status).toBe(204);
      expect((await wave(ana, sam)).status).toBe(204);
      expect(await count("waves")).toBe(2);
      expect(await waves(sam)).toEqual([
        { memberId: ana.id, name: "Ana", groupIds: [other] },
        { memberId: maya.id, name: "Maya", groupIds: expect.arrayContaining([crew, other]) as string[] },
      ]);
      expect(await waves(maya)).toEqual([]);
      // Their next day is another wave; a day it isn't anywhere is refused.
      expect((await wave(maya, sam, "2026-11-03")).status).toBe(204);
      expect(await count("waves")).toBe(3);
      expect(await waves(sam)).toHaveLength(2);
      for (const day of ["2026-11-01", "2026-11-04", "today"]) expect((await wave(maya, sam, day)).status).toBe(400);
      for (const query of ["", "?day=today", "?day=2026-11-04"]) {
        expect((await call(handleListWaves, sam, undefined, deps, `/waves${query}`)).status).toBe(400);
      }
    });

    test("a line or sticker reaches only the person waved at; a second wave that day doesn't change it", async () => {
      const [maya, sam, ana] = await three();
      const groupId = await oldGroup(maya, sam, ana);
      expect((await wave(maya, sam, TODAY, { with: "sticker.high-five" })).status).toBe(204);
      expect((await wave(maya, sam, TODAY, { with: "line.thank-you" })).status).toBe(204);
      expect((await wave(maya, sam)).status).toBe(204);
      expect((await wave(ana, sam)).status).toBe(204);
      // A plain wave looks as it did before there were lines.
      expect(await waves(sam)).toEqual([
        { memberId: ana.id, name: "Ana", groupIds: [groupId] },
        { memberId: maya.id, name: "Maya", groupIds: [groupId], with: "sticker.high-five" },
      ]);
      // Not for the one who sent it, or for anyone else in the group, wherever they look.
      for (const who of [maya, ana]) {
        const seenBy = [await waves(who), await list(who), await read(who, groupId)];
        expect(JSON.stringify(seenBy)).not.toContain("sticker.");
      }
      // Tomorrow's can carry something else.
      await wave(maya, sam, "2026-11-03", { with: "line.thank-you" });
      expect(await waves(sam, "2026-11-03")).toMatchObject([{ with: "line.thank-you" }]);
    });

    test("every id on the list can be stored; anything else is refused, and no wave is kept", async () => {
      const [maya, sam] = await two();
      await oldGroup(maya, sam);
      for (const id of WAVE_EXTRAS) {
        expect((await wave(maya, sam, TODAY, { with: id })).status, id).toBe(204);
        expect(await waves(sam), id).toMatchObject([{ with: id }]);
        await pg.db.query("delete from waves");
      }
      for (const extra of ["Hi Sam", "line.nope", "sticker.HIGH-FIVE", "toString", "", null, 1, ["line.thank-you"]]) {
        expect(await errorOf(await wave(maya, sam, TODAY, { with: extra }))).toEqual({ status: 400, code: "bad_request" });
      }
      expect(await count("waves")).toBe(0);
    });

    test("only between people in the same group, the same answer for anyone else, and gone with the group", async () => {
      const [maya, sam, ana] = await three();
      const groupId = await oldGroup(maya, sam);
      await oldGroup(ana);
      await oldGroup(sam);
      for (const to of [ana, maya, { id: NOBODY }]) expect(await errorOf(await wave(maya, to))).toEqual({ status: 404, code: "member_not_in_group" });
      await wave(maya, sam);
      expect(await waves(sam)).toHaveLength(1);
      // Sam has another group, so the wave is kept, but Maya isn't in it.
      await call(handleLeaveGroup, sam, { groupId });
      expect(await count("waves")).toBe(1);
      expect(await waves(sam)).toEqual([]);
    });

    test("two people waving at each other at the same time both get through", async () => {
      const [maya, sam] = await two();
      await oldGroup(maya, sam);
      const started = performance.now();
      const both = await during([holdMember(maya), holdMember(sam)], () => Promise.all([wave(maya, sam), wave(sam, maya)]), 2);
      expect(both.map((r) => r.status)).toEqual([204, 204]);
      // Postgres takes a second to notice a deadlock, which would then be tried again.
      expect(performance.now() - started).toBeLessThan(900);
      expect([await waves(maya), await waves(sam)].map((w) => w.length)).toEqual([1, 1]);
    });

    test("a wave at someone who is just leaving finds them gone", async () => {
      const [maya, sam] = await two();
      await oldGroup(maya, sam);
      const waved = await during([holdMember(sam), ["delete from memberships where member_id = $1", [sam.id]]], () => wave(maya, sam));
      expect(waved.status).toBe(404);
      expect(await count("waves")).toBe(0);
    });
  });

  describe("reports", () => {
    const reports = async () =>
      (await pg.db.query("select id, reporter_id, member_id, group_id, reason, reported_name, handled_on from reports order by created_at")).rows as Record<string, unknown>[];
    const withNotifier = (notify: ReportNotifier["notify"]) => makeDeps({ groupsDb: pg.db, reportNotifier: { notify } });

    test("keep the reason and the name as it was, and the email has only the id and the reason", async () => {
      const told: ReportNotice[] = [];
      deps = withNotifier((report) => Promise.resolve(void told.push(report)));
      const [maya, sam] = await two();
      const groupId = await oldGroup(maya, sam);
      expect((await call(handleReport, maya, { memberId: sam.id, reason: "impersonation" })).status).toBe(204);
      deps.clock.now = new Date(TEST_NOW.getTime() + 1000);
      expect((await call(handleReport, sam, { groupId, reason: "offensive_name" })).status).toBe(204);
      await pg.db.query("update members set name = 'Other'");
      const rows = await reports();
      expect(rows).toMatchObject([
        { reporter_id: maya.id, member_id: sam.id, group_id: null, reason: "impersonation", reported_name: "Sam", handled_on: null },
        { reporter_id: sam.id, member_id: null, group_id: groupId, reason: "offensive_name", reported_name: "Crew" },
      ]);
      expect(told).toEqual(rows.map((row) => ({ reportId: row.id, reason: row.reason })));
      expect(deps.logs.at(-1)).toEqual({ route: "groups.report", status: 204, latencyMs: expect.any(Number) as number });
    });

    test("only about someone in a shared group or a group they're in, with a reason on the list and no text", async () => {
      const [maya, sam, ana] = await three();
      const groupId = await oldGroup(maya, sam);
      for (const memberId of [ana.id, maya.id, NOBODY]) {
        expect(await errorOf(await call(handleReport, maya, { memberId, reason: "other" }))).toEqual({ status: 404, code: "member_not_in_group" });
      }
      for (const id of [groupId, NOBODY]) {
        expect(await errorOf(await call(handleReport, ana, { groupId: id, reason: "other" }))).toEqual({ status: 404, code: "group_not_found" });
      }
      for (const body of [{ memberId: sam.id }, { memberId: sam.id, reason: "rude" }, { memberId: sam.id, reason: "other", text: "x" }, { memberId: sam.id, groupId, reason: "other" }, { reason: "other" }]) {
        expect((await call(handleReport, maya, body)).status, JSON.stringify(body)).toBe(400);
      }
      expect(await count("reports")).toBe(0);
    });

    test("the same report again, one after the other or at once, waits with the first; a handled one doesn't stop a new one", async () => {
      const notify = vi.fn(() => Promise.resolve());
      deps = withNotifier(notify);
      const [maya, sam] = await two();
      await oldGroup(maya, sam);
      const report = (reason = "other") => call(handleReport, maya, { memberId: sam.id, reason });
      const both = await during([holdMember(maya)], () => Promise.all([report(), report()]), 2);
      expect(both.map((r) => r.status)).toEqual([204, 204]);
      expect((await report()).status).toBe(204);
      expect([await count("reports"), notify.mock.calls.length]).toEqual([1, 1]);
      await report("bothering_me");
      await pg.db.query("update reports set handled_on = $1", [TODAY]);
      await report();
      expect(await count("reports")).toBe(3);
    });

    test("no email set up, a failed one and one that never answers don't fail the report, and the log says so without the error", async () => {
      const [maya, sam] = await two();
      await oldGroup(maya, sam);
      const setups: [on: TestDeps, reason: string][] = [
        [deps, "not_configured"],
        [withNotifier(() => Promise.reject(new Error("Maya's email bounced"))), "unexpected"],
        [
          withNotifier(() => {
            throw new Error("Maya's email bounced");
          }),
          "unexpected",
        ],
        [withNotifier(() => new Promise(() => {})), "no_answer"],
      ];
      for (const [on, reason] of setups) {
        await pg.db.query("delete from reports");
        expect((await call(handleReport, maya, { memberId: sam.id, reason: "other" }, on)).status).toBe(204);
        expect(await count("reports")).toBe(1);
        expect(on.logs.at(-1)).toEqual({ route: "groups.report", status: 204, latencyMs: expect.any(Number) as number, alert: "report_not_emailed", reason });
      }
    });
  });

  describe("the daily clean-up", () => {
    const run = (on: TestDeps = deps, authorization: string | null = "Bearer cron-secret-for-tests") =>
      handleCleanUp(new Request("https://proxy.test/api/groups/clean-up", { headers: authorization === null ? {} : { authorization } }), on);
    const clean = async () => expect((await run()).status).toBe(204);

    test("answers only Vercel's cron, and nobody when there's no usable secret", async () => {
      const [maya] = await two();
      await seen(maya, "2026-01-01");
      for (const sent of [null, "", "Bearer ", "Bearer cron-secret-for-test", "cron-secret-for-tests", "Bearer undefined"]) {
        expect(await errorOf(await run(deps, sent)), String(sent)).toEqual({ status: 401, code: "cron_auth_failed" });
      }
      for (const secret of ["", "short"]) {
        const unset = makeDeps({ groupsDb: pg.db, env: { CRON_SECRET: secret } });
        for (const sent of [null, `Bearer ${secret}`, "Bearer undefined"]) expect((await run(unset, sent)).status).toBe(500);
        expect(unset.logs.at(-1)).toMatchObject({ route: "groups.clean_up", code: "server_error", reason: "config" });
      }
      expect(await count("members")).toBe(2);
      await clean();
      expect(await count("members")).toBe(1);
    });

    test("deletes what's past its time and nothing a day younger, and a second run changes nothing", async () => {
      const [maya, sam] = await two();
      const groupId = await oldGroup(maya, sam);
      const late = await start(maya, "Late");
      await pg.db.query("insert into stones select $1, unnest($2::date[]), 'logged'", [maya.id, ["2026-09-06", "2026-09-07"]]);
      await pg.db.query("insert into waves select $1, $2, unnest($3::date[])", [maya.id, sam.id, ["2026-09-06", "2026-09-07"]]);
      await pg.db.query("update invites set expires_at = $1", [TEST_NOW]);
      await pg.db.query("insert into invites (group_id, code_hash, expires_at) values ($1, $2, $3)", [late, Buffer.alloc(32), new Date(TEST_NOW.getTime() + 1)]);
      await pg.db.query(
        "insert into reports (member_id, reason, reported_name, created_at, handled_on) select $1, 'other', 'Maya', '2026-01-01', unnest($2::date[])",
        [maya.id, ["2026-10-03", "2026-10-04", null]],
      );
      await pg.db.query("insert into bans values ($1, '2025-11-02', 'other'), ($2, '2025-11-03', 'other')", [Buffer.alloc(32, 1), Buffer.alloc(32, 2)]);
      await pg.db.query("insert into left_groups values ($1, $2, 'A', 2, '2026-05-02'), ($1, $3, 'B', 2, '2026-05-03')", [maya.id, groupId, late]);
      const left = async () => ({
        stones: (await pg.db.query("select day::text from stones")).rows,
        waves: (await pg.db.query("select day::text from waves")).rows,
        invites: (await pg.db.query("select group_id from invites")).rows,
        reports: (await pg.db.query("select handled_on::text from reports order by 1")).rows,
        bans: (await pg.db.query("select banned_on::text from bans")).rows,
        notices: (await pg.db.query("select group_name from left_groups")).rows,
        members: await count("members"),
        memberships: await count("memberships"),
      });
      const expected = {
        stones: [{ day: "2026-09-07" }],
        waves: [{ day: "2026-09-07" }],
        invites: [{ group_id: late }],
        reports: [{ handled_on: "2026-10-04" }, { handled_on: null }],
        bans: [{ banned_on: "2025-11-03" }],
        notices: [{ group_name: "B" }],
        members: 2,
        memberships: 3,
      };
      await clean();
      expect(await left()).toEqual(expected);
      await clean();
      expect(await left()).toEqual(expected);
      expect(deps.logs.at(-1)).toEqual({ route: "groups.clean_up", status: 204, latencyMs: expect.any(Number) as number });
    });

    test("takes people out by each group's own months, keeps the invite on, and the app can say why, once", async () => {
      const [maya, sam] = await two();
      const short = await start(maya, "Short");
      await join(maya, short, sam);
      const long = await start(maya, "Long");
      await join(maya, long, sam);
      await pg.db.query("update groups set inactive_months = case name when 'Short' then 1 else 3 end");
      await send(sam, { [TODAY]: "logged" });
      await seen(sam, "2026-10-03");
      await clean();
      expect(await count("memberships")).toBe(4);
      await seen(sam, "2026-10-02");
      await clean();
      await clean();
      expect(await count("invites")).toBe(2);
      expect(await count("stones")).toBe(1);

      const { groups, leftGroups } = await list(sam);
      expect(groups.map((g) => g.name)).toEqual(["Long"]);
      expect(leftGroups).toEqual([{ groupId: short, name: "Short", inactiveMonths: 1 }]);
      expect(await list(maya)).not.toHaveProperty("leftGroups");
      for (let i = 0; i < 2; i++) expect((await call(handleLeftSeen, sam, { groupId: short })).status).toBe(204);
      expect(await list(sam)).not.toHaveProperty("leftGroups");
    });

    test("whoever runs it goes too: it's handed on without its invite, and coming back ends the notice", async () => {
      const [maya, sam, ana] = await three();
      const groupId = await oldGroup(maya, sam, ana);
      await send(maya, { [TODAY]: "logged" });
      // Sam would take over, and has been away as long.
      await seen(maya, "2026-09-02");
      await seen(sam, "2026-09-01");
      await clean();
      expect([await count("invites"), await count("stones"), await count("members")]).toEqual([0, 0, 3]);
      expect((await list(ana)).groups).toMatchObject([{ youRunIt: true, members: [{ name: "Ana" }], running: { tookOver: true } }]);
      expect((await list(maya)).leftGroups).toEqual([{ groupId, name: "Crew", inactiveMonths: 2 }]);
      await join(ana, groupId, maya);
      expect(await list(maya)).toMatchObject({ groups: [{ groupId }] });
      expect(await list(maya)).not.toHaveProperty("leftGroups");
      expect((await list(sam)).leftGroups).toHaveLength(1);
    });

    test("everyone away: the group goes, and they can still be told", async () => {
      const [maya, sam] = await two();
      await oldGroup(maya, sam);
      await pg.db.query("update members set last_seen_on = '2026-08-01'");
      await clean();
      expect([await count("groups"), await count("memberships")]).toEqual([0, 0]);
      expect((await list(sam)).leftGroups).toHaveLength(1);
    });

    test("leaving, or being removed by someone, leaves no notice", async () => {
      const [maya, sam, ana] = await three();
      const groupId = await oldGroup(maya, sam, ana);
      await call(handleLeaveGroup, sam, { groupId });
      await call(handleRemoveFromGroup, maya, { groupId, memberId: ana.id });
      expect(await count("left_groups")).toBe(0);
    });

    test("deletes a member after 6 months with no requests, in a group or not", async () => {
      const [maya, sam, ana] = await three();
      const groupId = await oldGroup(maya, sam);
      await seen(maya, "2026-05-02");
      await seen(ana, "2026-05-03");
      await clean();
      expect((await pg.db.query("select name from members order by name")).rows).toEqual([{ name: "Ana" }, { name: "Sam" }]);
      expect((await list(sam)).groups).toMatchObject([{ groupId, youRunIt: true }]);
      expect((await call(handleListGroups, maya)).status).toBe(401);
    });

    test("after missed days it catches up in one run", async () => {
      const [maya, sam] = await two();
      await oldGroup(maya, sam);
      await send(maya, { [TODAY]: "logged" });
      at("2027-08-01T12:00:00Z");
      await clean();
      for (const table of ["members", "groups", "memberships", "invites", "stones", "waves", "left_groups"]) expect(await count(table), table).toBe(0);
    });

    /** What opening the app does to their row. */
    const opening = (who: Person): [string, unknown[]] => ["update members set last_seen_on = $2 where id = $1", [who.id, TODAY]];

    test("someone who opens Steady while it runs stays in, and isn't deleted", async () => {
      const [maya, sam] = await two();
      await oldGroup(maya, sam);
      await seen(sam, "2026-08-01");
      expect((await during([opening(sam)], () => run())).status).toBe(204);
      expect((await list(sam)).groups).toHaveLength(1);
      expect(await count("left_groups")).toBe(0);
      await seen(sam, "2026-01-01");
      expect((await during([opening(sam)], () => run())).status).toBe(204);
      expect(await count("members")).toBe(2);
    });

    test("someone who opens Steady just after it took them out is told, not shown half of it", async () => {
      const [maya, sam] = await two();
      const groupId = await oldGroup(maya, sam);
      await seen(sam, "2026-08-01");
      // The clean-up has Sam's row and waits for the group; Sam's request waits for Sam's row.
      const [cleaned, opened] = await during(
        [["select 1 from groups where id = $1 for update", [groupId]]],
        async () => {
          const cleaning = run();
          await waitingForLock(1);
          return Promise.all([cleaning, list(sam)]);
        },
        2,
      );
      expect(cleaned.status).toBe(204);
      expect(opened).toMatchObject({ groups: [], leftGroups: [{ groupId }] });
    });

    test("two runs at once: no error, and the same as one", async () => {
      const [maya, sam, ana] = await three();
      await oldGroup(maya, sam, ana);
      await oldGroup(sam, maya, ana);
      await seen(maya, "2026-08-01");
      await seen(sam, "2026-01-01");
      const both = await during([holdMember(maya), holdMember(sam)], () => Promise.all([run(), run()]), 2);
      expect(both.map((r) => r.status)).toEqual([204, 204]);
      expect([await count("members"), await count("memberships"), await count("left_groups")]).toEqual([2, 2, 2]);
    });

    test("with Groups switched off, dates still count but nobody is taken out: they can't show they're here", async () => {
      const [maya, sam] = await two();
      await oldGroup(maya, sam);
      await pg.db.query("insert into stones values ($1, '2026-09-06', 'logged')", [maya.id]);
      await seen(maya, "2026-01-01");
      await seen(sam, "2026-08-01");
      expect((await run(makeDeps({ groupsDb: pg.db, env: { GROUPS_ENABLED: "" } }))).status).toBe(204);
      expect([await count("stones"), await count("members"), await count("memberships")]).toEqual([0, 2, 2]);
    });

    test("one failure doesn't stop the rest, and the log has only its code", async () => {
      const [maya, sam] = await two();
      await oldGroup(maya, sam);
      await seen(sam, "2026-08-01");
      await pg.db.query("alter table waves rename to waves_away");
      try {
        // Sam's last group: `takeOut` needs waves too, so Sam stays until it works.
        await pg.db.query("insert into bans values ($1, '2025-01-01', 'other')", [Buffer.alloc(32)]);
        expect((await run()).status).toBe(500);
      } finally {
        await pg.db.query("alter table waves_away rename to waves");
      }
      expect(deps.logs.at(-1)).toMatchObject({ route: "groups.clean_up", code: "server_error", reason: "42P01" });
      expect([await count("bans"), await count("memberships"), await count("left_groups")]).toEqual([0, 2, 0]);
      await clean();
      expect(await count("memberships")).toBe(1);
    });

    test("out of time, it stops and says so; the next run finishes", async () => {
      const [maya, sam] = await two();
      await oldGroup(maya, sam);
      await seen(sam, "2026-08-01");
      expect(await cleanUp(pg.db, TEST_NOW, { inactivity: true, budgetMs: 0 })).toEqual({ finished: false });
      expect(await count("memberships")).toBe(2);
      expect(await cleanUp(pg.db, TEST_NOW, { inactivity: true })).toEqual({ finished: true });
      expect(await count("memberships")).toBe(1);
    });
  });

  test("every new endpoint for members needs their secret and stops at the kill switch", async () => {
    const [maya, sam] = await two();
    const groupId = await oldGroup(maya, sam);
    const bodies: [Handler, unknown][] = [
      [handleSendStones, { start: FRIDAY, days: {} }],
      [handleReadWeek, { groupId, start: FRIDAY }],
      [handleWave, { memberId: sam.id, day: TODAY }],
      [handleListWaves, undefined],
      [handleReport, { memberId: sam.id, reason: "other" }],
      [handleLeftSeen, { groupId }],
    ];
    const off = makeDeps({ env: { GROUPS_ENABLED: "" } });
    for (const [handler, body] of bodies) {
      expect(await errorOf(await call(handler, { ...maya, secret: "B".repeat(43) }, body))).toEqual({ status: 401, code: "member_auth_failed" });
      expect(await errorOf(await call(handler, maya, body, off))).toEqual({ status: 503, code: "groups_disabled" });
    }
    expect([await count("waves"), await count("reports")]).toEqual([0, 0]);
  });

  test("log lines name nobody", async () => {
    const [maya, sam] = await two();
    const groupId = await oldGroup(maya, sam);
    await send(maya, { [TODAY]: "logged" });
    await read(sam, groupId);
    await wave(maya, sam, TODAY, { with: "line.rooting-for-you" });
    await wave(sam, maya, TODAY, { with: "Hello Maya" });
    await waves(sam);
    await call(handleReport, maya, { memberId: sam.id, reason: "offensive_name" });
    const reportId = (await pg.db.query<{ id: string }>("select id from reports")).rows[0]!.id;
    await seen(sam, "2026-08-01");
    await handleCleanUp(new Request("https://proxy.test/", { headers: { authorization: "Bearer cron-secret-for-tests" } }), deps);
    await call(handleLeftSeen, sam, { groupId });
    const lines = JSON.stringify(deps.logs);
    for (const secret of [maya.id, sam.id, maya.secret, sam.secret, groupId, reportId, "Maya", "Sam", "Crew", "offensive_name", "cron-secret", TODAY, "rooting", "Rooting", "Hello"]) {
      expect(lines).not.toContain(secret);
    }
    for (const entry of deps.logs) expect(["alert", "code", "latencyMs", "reason", "route", "status"]).toEqual(expect.arrayContaining(Object.keys(entry)));
  });
});
