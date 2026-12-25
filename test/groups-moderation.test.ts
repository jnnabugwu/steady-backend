import { spawn } from "node:child_process";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { Deps } from "../src/deps.js";
import { appealCode, hashSecret, MEMBER_HEADERS } from "../src/groups/auth.js";
import type { GroupView } from "../src/groups/groups.js";
import type { MemberId } from "../src/groups/ids.js";
import { createMember } from "../src/groups/members.js";
import { banPerson, dismissReport, findBan, findReport, liftBan, listWaitingReports, resetName, type ReportView } from "../src/groups/moderation.js";
import {
  handleChangeGroup,
  handleCreateGroup,
  handleInvite,
  handleJoinGroup,
  handleListGroups,
  handleRenameMember,
  handleReport,
  handleSendStones,
} from "../src/handlers/groups.js";
import { makeDeps, TEST_NOW, type TestDeps } from "./helpers/harness.js";
import { createTestDatabase, skipWithoutPostgres, type TestDatabase } from "./helpers/postgres.js";

interface Person {
  id: MemberId;
  secret: string;
}

/** Reports arrive through the real endpoint; what Jordan does about them is called as the command does. */
describe.skipIf(skipWithoutPostgres)("handling reports (Postgres)", () => {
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
  const three = async () => {
    const made: Person[] = [];
    for (const name of ["Maya", "Sam", "Ana"]) {
      const secret = String(people++).padStart(43, "B");
      made.push({ id: await createMember(pg.db, name, hashSecret(secret), TEST_NOW), secret });
    }
    return made as [Person, Person, Person];
  };
  const call = (handler: (request: Request, deps: Deps) => Promise<Response>, who: Person, body?: unknown) =>
    handler(
      new Request("https://proxy.test/api/groups", {
        method: body === undefined ? "GET" : "POST",
        headers: { [MEMBER_HEADERS.id]: who.id, [MEMBER_HEADERS.secret]: who.secret },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      deps,
    );
  const jsonOf = async <T>(response: Response): Promise<T> => {
    expect(response.status, await response.clone().text()).toBeLessThan(300);
    return (await response.json()) as T;
  };
  const errorOf = async (response: Response) => ((await response.json()) as { error: Record<string, unknown> }).error;
  /** A second later each time, so groups keep the order they were made in. */
  const tick = () => {
    deps.clock.now = new Date(deps.clock.now.getTime() + 1000);
  };
  const start = async (who: Person, name = "Crew") => {
    tick();
    return (await jsonOf<{ group: GroupView }>(await call(handleCreateGroup, who, { name }))).group.groupId;
  };
  const invite = async (owner: Person, groupId: string) => (await jsonOf<{ code: string }>(await call(handleInvite, owner, { groupId, on: true }))).code;
  /** A group with a working invite. */
  const groupOf = async (owner: Person, ...others: Person[]) => {
    const groupId = await start(owner);
    const code = await invite(owner, groupId);
    for (const other of others) {
      tick();
      await jsonOf(await call(handleJoinGroup, other, { code }));
    }
    return { groupId, code };
  };
  const list = async (who: Person) => jsonOf<{ groups: GroupView[]; nameReset?: boolean }>(await call(handleListGroups, who));
  const report = async (from: Person, target: { memberId: string } | { groupId: string }, reason = "offensive_name"): Promise<ReportView> => {
    tick();
    expect((await call(handleReport, from, { ...target, reason })).status).toBe(204);
    return (await listWaitingReports(pg.db)).at(-1)!;
  };
  const count = async (table: string): Promise<number> => (await pg.db.query<{ n: number }>(`select count(*)::int as n from ${table}`)).rows[0]!.n;

  /** Another transaction does `held`, `work` starts and has to wait (`waiting` queries at once), then the other commits. */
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
      other.release(true);
    }
  };
  const waitingForLock = (queries: number) =>
    expect
      .poll(async () => (await pg.db.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rowCount)
      .toBe(queries);

  test("waiting reports are listed oldest first, with the name then and now, and found by how the id starts", async () => {
    const [maya, sam, ana] = await three();
    const { groupId } = await groupOf(maya, sam, ana);
    const first = await report(sam, { memberId: ana.id }, "impersonation");
    const second = await report(ana, { groupId });
    await call(handleRenameMember, ana, { name: "Bo" });
    expect(await listWaitingReports(pg.db)).toMatchObject([
      { id: first.id, about: "member", reason: "impersonation", nameThen: "Ana", nameNow: "Bo", handledOn: null, person: { memberId: ana.id, groups: 1, runs: 0 } },
      { id: second.id, about: "group", nameThen: "Crew", nameNow: "Crew", person: { memberId: maya.id, name: "Maya", groups: 1, runs: 1 } },
    ]);
    expect((await findReport(pg.db, first.id.slice(0, 8).toUpperCase()))?.id).toBe(first.id);
    for (const start of ["", first.id.slice(0, 3), "%%%%", "00000000"]) expect(await findReport(pg.db, start)).toBeNull();
    // Two that start the same: neither, rather than a guess.
    await pg.db.query("update reports set id = overlay(id::text placing 'abcd' from 1 for 4)::uuid");
    expect(await findReport(pg.db, "abcd")).toBeNull();
  });

  test("dismissing closes one report and changes nothing else", async () => {
    const [maya, sam, ana] = await three();
    await groupOf(maya, sam, ana);
    const first = await report(sam, { memberId: ana.id });
    const other = await report(maya, { memberId: ana.id });
    expect(await dismissReport(pg.db, first.id, TEST_NOW)).toBe(true);
    expect(await dismissReport(pg.db, first.id, new Date("2026-12-01T00:00:00Z"))).toBe(false);
    expect((await listWaitingReports(pg.db)).map((r) => r.id)).toEqual([other.id]);
    expect(await findReport(pg.db, first.id)).toMatchObject({ handledOn: "2026-11-02", nameNow: "Ana" });
    expect(await list(ana)).not.toHaveProperty("nameReset");
  });

  test("resetting a member's name tells their app until they choose another, and closes every report of that name", async () => {
    const [maya, sam, ana] = await three();
    await groupOf(maya, sam, ana);
    const older = await report(sam, { memberId: ana.id });
    await call(handleRenameMember, ana, { name: "Bo" });
    const shown = await report(maya, { memberId: ana.id });
    await report(sam, { memberId: ana.id }, "bothering_me");
    await report(ana, { memberId: sam.id });
    expect(await resetName(pg.db, shown, TEST_NOW)).toBe(true);
    // Still waiting: the one about the name before, and the one about Sam.
    expect((await listWaitingReports(pg.db)).map((r) => [r.nameThen, r.nameNow])).toEqual([["Ana", "Friend"], ["Sam", "Sam"]]);
    expect((await findReport(pg.db, older.id))?.handledOn).toBeNull();
    expect(await list(ana)).toMatchObject({ nameReset: true, groups: [{ members: [{ name: "Maya" }, { name: "Sam" }, { name: "Friend" }] }] });
    expect(await list(sam)).not.toHaveProperty("nameReset");
    await call(handleRenameMember, ana, { name: "Ann" });
    expect(await list(ana)).not.toHaveProperty("nameReset");
  });

  test("resetting a group's name tells only whoever runs it", async () => {
    const [maya, sam] = await three();
    const { groupId } = await groupOf(maya, sam);
    expect(await resetName(pg.db, await report(sam, { groupId }), TEST_NOW)).toBe(true);
    expect(await list(maya)).toMatchObject({ groups: [{ name: "Group", running: { nameReset: true } }] });
    expect((await list(sam)).groups[0]).not.toHaveProperty("running");
    await call(handleChangeGroup, maya, { groupId, name: "Stackers" });
    expect(await list(maya)).toMatchObject({ groups: [{ name: "Stackers", running: { nameReset: false } }] });
    expect(await listWaitingReports(pg.db)).toEqual([]);
  });

  test("a name changed after it was shown isn't reset, even at the same moment", async () => {
    const [maya, sam, ana] = await three();
    await groupOf(maya, sam, ana);
    const shown = await report(sam, { memberId: ana.id });
    const reset = await during([["update members set name = 'Bo' where id = $1", [ana.id]]], () => resetName(pg.db, shown, TEST_NOW));
    expect(reset).toBe(false);
    expect(await list(ana)).not.toHaveProperty("nameReset");
    expect(await listWaitingReports(pg.db)).toHaveLength(1);
  });

  test("a ban deletes them, hands on what they ran, turns off every invite, and keeps only the hash, day and reason", async () => {
    const [maya, sam, ana] = await three();
    const ran = await groupOf(sam, maya);
    const alone = await start(sam);
    const joined = await groupOf(maya, sam);
    const elsewhere = await groupOf(ana);
    await call(handleSendStones, sam, { start: "2026-10-30", days: { "2026-11-02": "logged" } });
    await pg.db.query("insert into waves values ($1, $2, '2026-11-02')", [sam.id, maya.id]);
    const sent = await report(sam, { memberId: maya.id }, "other");
    const shown = await report(maya, { memberId: sam.id }, "bothering_me");
    expect(shown.person).toMatchObject({ groups: 3, runs: 2 });
    expect(await banPerson(pg.db, shown, TEST_NOW)).toBe(true);

    expect((await pg.db.query("select secret_hash, banned_on::text, reason from bans")).rows).toEqual([
      { secret_hash: Buffer.from(hashSecret(sam.secret)), banned_on: "2026-11-02", reason: "bothering_me" },
    ]);
    expect((await list(maya)).groups).toMatchObject([
      { groupId: ran.groupId, youRunIt: true, members: [{ name: "Maya" }], running: { inviteExpiresAt: null, tookOver: true } },
      { groupId: joined.groupId, members: [{ name: "Maya" }], running: { inviteExpiresAt: null, tookOver: false } },
    ]);
    expect((await pg.db.query("select 1 from groups where id = $1", [alone])).rowCount).toBe(0);
    expect((await pg.db.query("select group_id from invites")).rows).toEqual([{ group_id: elsewhere.groupId }]);
    for (const table of ["stones", "waves"]) expect(await count(table), table).toBe(0);
    // Theirs stays without saying who sent it; the one about them is gone.
    expect((await pg.db.query("select id, reporter_id from reports")).rows).toEqual([{ id: sent.id, reporter_id: null }]);
    expect(await errorOf(await call(handleListGroups, sam))).toEqual({ code: "member_banned", appealCode: appealCode(hashSecret(sam.secret)) });
    expect(await banPerson(pg.db, shown, TEST_NOW)).toBe(false);
  });

  test("a ban from a group's report is only for who was shown, and the report waits until the name changes", async () => {
    const [maya, sam, ana] = await three();
    const { groupId } = await groupOf(maya, sam, ana);
    const shown = await report(ana, { groupId });
    // Handed to Sam while the ban waits: nobody is banned.
    const handed = await during(
      [
        ["select 1 from groups where id = $1 for update", [groupId]],
        ["update groups set owner_id = $2 where id = $1", [groupId, sam.id]],
      ],
      () => banPerson(pg.db, shown, TEST_NOW),
    );
    expect(handed).toBe(false);
    expect([await count("bans"), await count("members")]).toEqual([0, 3]);

    const again = (await findReport(pg.db, shown.id))!;
    expect(again.person.memberId).toBe(sam.id);
    expect(await banPerson(pg.db, again, TEST_NOW)).toBe(true);
    const left = (await findReport(pg.db, shown.id))!;
    expect(left).toMatchObject({ handledOn: null, nameNow: "Crew", person: { memberId: maya.id } });
    await call(handleChangeGroup, maya, { groupId, name: "Stackers" });
    expect(await banPerson(pg.db, left, TEST_NOW)).toBe(true);
    expect((await findReport(pg.db, shown.id))?.handledOn).toBe("2026-11-02");
  });

  test("banned while joining a group: out of that one too, and its invite is off", async () => {
    const [maya, sam, ana] = await three();
    await groupOf(maya, sam);
    const { groupId } = await groupOf(ana);
    const shown = await report(maya, { memberId: sam.id });
    const banned = await during(
      [
        ["select 1 from members where id = $1 for update", [sam.id]],
        ["insert into memberships (group_id, member_id) values ($1, $2)", [groupId, sam.id]],
      ],
      () => banPerson(pg.db, shown, TEST_NOW),
    );
    expect(banned).toBe(true);
    expect(await count("invites")).toBe(0);
    expect((await list(ana)).groups).toMatchObject([{ members: [{ name: "Ana" }] }]);
  });

  test("joining while being banned: they don't get in", async () => {
    const [maya, sam, ana] = await three();
    const first = await groupOf(maya, sam);
    const { code } = await groupOf(ana);
    const shown = await report(maya, { memberId: sam.id });
    const [banned, joined] = await during(
      [["select 1 from groups where id = $1 for update", [first.groupId]]],
      async () => {
        const banning = banPerson(pg.db, shown, TEST_NOW);
        await waitingForLock(1);
        return Promise.all([banning, call(handleJoinGroup, sam, { code })]);
      },
      2,
    );
    expect(banned).toBe(true);
    expect(joined.status).toBe(401);
    expect((await list(ana)).groups).toMatchObject([{ members: [{ name: "Ana" }] }]);
  });

  test("a ban is lifted from its code, however it's typed", async () => {
    const [maya, sam, ana] = await three();
    await groupOf(maya, sam, ana);
    await banPerson(pg.db, await report(maya, { memberId: sam.id }), TEST_NOW);
    await banPerson(pg.db, await report(maya, { memberId: ana.id }, "other"), TEST_NOW);
    // One whose code has a 0 and a 1 in it.
    await pg.db.query("insert into bans values (decode(repeat('00', 4) || '01' || repeat('00', 27), 'hex'), '2026-11-02', 'other')");
    expect(await findBan(pg.db, "oooo-oool")).toMatchObject({ reason: "other" });
    const code = appealCode(hashSecret(sam.secret));
    for (const typed of [code, code.toLowerCase(), ` ${code.replace("-", " ")} `]) {
      expect(await findBan(pg.db, typed)).toMatchObject({ bannedOn: "2026-11-02", reason: "offensive_name" });
    }
    for (const typed of ["", code.slice(0, 4), "ZZZZ-ZZZZ"]) expect(await findBan(pg.db, typed)).toBeNull();
    const ban = (await findBan(pg.db, code))!;
    expect(await liftBan(pg.db, ban)).toBe(true);
    expect(await liftBan(pg.db, ban)).toBe(false);
    expect(await errorOf(await call(handleListGroups, sam))).toEqual({ code: "member_auth_failed" });
    expect(await errorOf(await call(handleListGroups, ana))).toMatchObject({ code: "member_banned" });
  });

  describe("npm run reports", () => {
    const run = (args: string[], answer = "", url = pg.url) =>
      new Promise<{ code: number | null; output: string }>((resolve, reject) => {
        const child = spawn(process.execPath, ["--import", "tsx", "scripts/reports.ts", ...args], {
          env: { ...process.env, GROUPS_DATABASE_URL: url },
        });
        let output = "";
        for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk: Buffer) => (output += chunk.toString()));
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, output }));
        child.stdin.end(answer);
      });

    test("handles reports from start to finish, says which database first, and does nothing without the word", async () => {
      const [maya, sam, ana] = await three();
      const { groupId } = await groupOf(maya, sam, ana);
      const about = await report(ana, { memberId: sam.id });
      const crew = await report(ana, { groupId });
      const extra = await report(sam, { memberId: ana.id });

      const [listed, noAnswer, wrong] = await Promise.all([run(["list"]), run(["ban", about.id]), run(["ban", about.id], "yes\n")]);
      expect(listed.output).toMatch(/^Database: steady_test_\w+ at \S+/);
      for (const text of [about.id, crew.id, extra.id, '"Sam", in 1 group, runs 0']) expect(listed.output).toContain(text);
      for (const { code, output } of [noAnswer, wrong]) {
        expect(output).toContain("Nothing was changed.");
        expect(code).toBe(1);
      }
      expect(await count("bans")).toBe(0);

      const [dismissed, reset, banned] = await Promise.all([
        run(["dismiss", extra.id.slice(0, 13)]),
        run(["reset-name", crew.id], "reset\n"),
        run(["ban", about.id], "ban\n"),
      ]);
      expect([dismissed.code, reset.code, banned.code], banned.output + reset.output).toEqual([0, 0, 0]);
      expect(await list(maya)).toMatchObject({ groups: [{ name: "Group", members: [{ name: "Maya" }, { name: "Ana" }] }] });
      const lifted = await run(["lift-ban", appealCode(hashSecret(sam.secret))], "lift\n");
      expect(lifted.output).toContain("Lifted.");
      expect(await count("bans")).toBe(0);
      expect((await run(["list"])).output).toContain("No reports waiting.");
      // No secret, hash or password, whatever was asked.
      const all = [listed, noAnswer, wrong, dismissed, reset, banned, lifted].map((r) => r.output).join("");
      for (const secret of [sam.secret, Buffer.from(hashSecret(sam.secret)).toString("hex"), "postgres://"]) expect(all).not.toContain(secret);
    }, 30_000);

    test("a wrong command says how to use it, without opening the database", async () => {
      for (const { code, output } of await Promise.all([run([]), run(["ban"]), run(["list", "x"]), run(["delete", "x"])])) {
        expect(code).toBe(1);
        expect(output).toContain("lift-ban <code>");
        expect(output).not.toContain("Database:");
      }
    }, 30_000);
  });
});
