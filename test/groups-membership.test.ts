import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { MEMBER_HEADERS, hashSecret } from "../src/groups/auth.js";
import type { MemberId } from "../src/groups/ids.js";
import { hashInviteCode, newInviteCode, readInviteCode } from "../src/groups/invites.js";
import { createMember, deleteMember } from "../src/groups/members.js";
import {
  handleChangeGroup,
  handleCreateGroup,
  handleInvite,
  handleJoinGroup,
  handleLeaveGroup,
  handleListGroups,
  handleRemoveFromGroup,
} from "../src/handlers/groups.js";
import type { GroupView } from "../src/groups/groups.js";
import type { Deps } from "../src/deps.js";
import { makeDeps, TEST_NOW, type TestDeps } from "./helpers/harness.js";
import { createTestDatabase, skipWithoutPostgres, type TestDatabase } from "./helpers/postgres.js";

interface Person {
  id: MemberId;
  secret: string;
}
type Handler = (request: Request, deps: Deps) => Promise<Response>;

const NOBODY = "00000000-0000-4000-8000-000000000000";
const DAY_MS = 24 * 60 * 60 * 1000;

describe("invite codes", () => {
  test("are 8 characters, none of them easy to mix up, and evenly spread", () => {
    let seed = 0;
    const seen = new Map<string, number>();
    for (let i = 0; i < 3200; i++) {
      const code = newInviteCode((size) => Uint8Array.from({ length: size }, () => seed++ % 256));
      expect(code).toMatch(/^[34679ACDEFGHJKMNPQRTVWXY]{8}$/);
      for (const character of code) seen.set(character, (seen.get(character) ?? 0) + 1);
    }
    expect(seen.size).toBe(24);
    const counts = [...seen.values()];
    expect(Math.max(...counts) / Math.min(...counts)).toBeLessThan(1.3);
  });

  test("read the same with or without a dash or spaces, in any case", () => {
    for (const typed of ["K7QM4XRD", "k7qm-4xrd", " K7QM 4XRD\n", "K7QM–4XRD"]) expect(readInviteCode(typed)).toBe("K7QM4XRD");
    for (const typed of ["", "K7QM4XR", "K7QM4XRDD", "K7QM4XR0", "K7QM4XR'"]) expect(readInviteCode(typed)).toBeNull();
  });
});

describe.skipIf(skipWithoutPostgres)("groups and membership (Postgres)", () => {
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
  const person = async (name = "Maya"): Promise<Person> => {
    const secret = String(people++).padStart(43, "A");
    return { id: await createMember(pg.db, name, hashSecret(secret), deps.now()), secret };
  };
  const persons = async (...names: string[]): Promise<Person[]> => {
    const made: Person[] = [];
    for (const name of names) made.push(await person(name));
    return made;
  };
  const call = (handler: Handler, who: Person, body?: unknown, headers: Record<string, string> = {}, on: TestDeps = deps) =>
    handler(
      new Request("https://proxy.test/api/groups", {
        method: body === undefined ? "GET" : "POST",
        headers: { [MEMBER_HEADERS.id]: who.id, [MEMBER_HEADERS.secret]: who.secret, ...headers },
        ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
      }),
      on,
    );
  const errorOf = async (response: Response) => ({ status: response.status, ...((await response.json()) as { error: Record<string, unknown> }).error });
  const groupOf = async (response: Response): Promise<GroupView> => {
    expect(response.status, await response.clone().text()).toBeLessThan(300);
    return ((await response.json()) as { group: GroupView }).group;
  };
  const list = async (who: Person): Promise<GroupView[]> =>
    ((await (await call(handleListGroups, who)).json()) as { groups: GroupView[] }).groups;
  const start = async (who: Person, name = "Crew") => (await groupOf(await call(handleCreateGroup, who, { name }))).groupId;
  const invite = async (who: Person, groupId: string): Promise<string> => {
    const response = await call(handleInvite, who, { groupId, on: true });
    expect(response.status).toBe(201);
    return ((await response.json()) as { code: string }).code;
  };
  const join = (who: Person, code: string) => call(handleJoinGroup, who, { code });
  const tick = () => {
    deps.clock.now = new Date(deps.clock.now.getTime() + 60_000);
  };
  /** A group run by the first, the rest joining a minute apart. */
  const groupWith = async (owner: Person, ...others: Person[]) => {
    const groupId = await start(owner);
    const code = await invite(owner, groupId);
    for (const other of others) {
      tick();
      await groupOf(await join(other, code));
    }
    return { groupId, code };
  };
  const count = async (table: string): Promise<number> => (await pg.db.query<{ n: number }>(`select count(*)::int as n from ${table}`)).rows[0]!.n;

  describe("starting and listing", () => {
    test("whoever starts a group runs it, and it's listed with the group limit", async () => {
      const [maya, sam] = (await persons("Maya", "Sam")) as [Person, Person];
      const response = await call(handleCreateGroup, maya, { name: " Crew " });
      expect(response.status).toBe(201);
      const group = await groupOf(response);
      expect(group).toEqual({
        groupId: expect.any(String) as string,
        name: "Crew",
        youRunIt: true,
        inactiveMonths: 2,
        members: [{ memberId: maya.id, name: "Maya", runsGroup: true }],
        running: { inviteExpiresAt: null, nextMemberId: null, tookOver: false, nameReset: false },
      });
      expect(await (await call(handleListGroups, maya)).json()).toEqual({ groupLimit: 3, groups: [group], memberSince: "2026-11-02" });
      expect(await (await call(handleListGroups, sam)).json()).toEqual({ groupLimit: 3, groups: [], memberSince: "2026-11-02" });
    });

    test("only whoever runs it sees the invite's expiry and who takes over; never the code", async () => {
      const [maya, sam] = (await persons("Maya", "Sam")) as [Person, Person];
      const { groupId, code } = await groupWith(maya, sam);
      await groupOf(await call(handleChangeGroup, maya, { groupId, nextMemberId: sam.id }));
      const [mine] = await list(maya);
      expect(mine?.running).toEqual({ inviteExpiresAt: new Date(TEST_NOW.getTime() + 7 * DAY_MS).toISOString(), nextMemberId: sam.id, tookOver: false, nameReset: false });
      const [theirs] = await list(sam);
      expect(theirs).toMatchObject({ youRunIt: false, inactiveMonths: 2, members: [{ name: "Maya", runsGroup: true }, { name: "Sam", runsGroup: false }] });
      expect(theirs).not.toHaveProperty("running");
      expect(JSON.stringify([mine, theirs])).not.toContain(code);
    });

    test("names follow the member rules, up to 40 characters", async () => {
      const maya = await person();
      expect((await call(handleCreateGroup, maya, { name: "a".repeat(40) })).status).toBe(201);
      for (const name of ["a".repeat(41), "  ", "fuck"]) expect(await errorOf(await call(handleCreateGroup, maya, { name }))).toEqual({ status: 422, code: "invalid_name" });
      for (const body of ["nope", {}, { name: "Crew", extra: 1 }]) expect((await call(handleCreateGroup, maya, body)).status).toBe(400);
    });
  });

  test("every endpoint needs a member's secret and stops at the kill switch", async () => {
    const maya = await person();
    const groupId = await start(maya);
    const bodies: [Handler, unknown][] = [
      [handleListGroups, undefined],
      [handleCreateGroup, { name: "Crew" }],
      [handleChangeGroup, { groupId, name: "Mine" }],
      [handleInvite, { groupId, on: true }],
      [handleJoinGroup, { code: "K7QM4XRD" }],
      [handleLeaveGroup, { groupId }],
      [handleRemoveFromGroup, { groupId, memberId: maya.id }],
    ];
    const off = makeDeps({ env: { GROUPS_ENABLED: "" } });
    for (const [handler, body] of bodies) {
      expect(await errorOf(await call(handler, { ...maya, secret: "B".repeat(43) }, body))).toEqual({ status: 401, code: "member_auth_failed" });
      expect(await errorOf(await call(handler, maya, body, {}, off))).toEqual({ status: 503, code: "groups_disabled" });
    }
    expect((await list(maya))[0]).toMatchObject({ groupId, name: "Crew" });
  });

  describe("who can do what", () => {
    test("someone outside a group can't tell it exists, read it or change it", async () => {
      const [maya, sam, ana] = (await persons("Maya", "Sam", "Ana")) as [Person, Person, Person];
      const { groupId } = await groupWith(maya, sam);
      for (const id of [groupId, NOBODY]) {
        const attempts: [Handler, unknown][] = [
          [handleChangeGroup, { groupId: id, name: "Mine" }],
          [handleInvite, { groupId: id, on: true }],
          [handleInvite, { groupId: id, on: false }],
          [handleLeaveGroup, { groupId: id }],
          [handleRemoveFromGroup, { groupId: id, memberId: sam.id }],
        ];
        for (const [handler, body] of attempts) expect(await errorOf(await call(handler, ana, body))).toEqual({ status: 404, code: "group_not_found" });
      }
      expect(await list(ana)).toEqual([]);
      expect((await list(maya))[0]?.members).toHaveLength(2);
      expect(await count("invites")).toBe(1);
    });

    test("a member who doesn't run it can't rename, invite, remove or change its settings", async () => {
      const [maya, sam, ana] = (await persons("Maya", "Sam", "Ana")) as [Person, Person, Person];
      const { groupId } = await groupWith(maya, sam, ana);
      const before = await list(maya);
      const attempts: [Handler, unknown][] = [
        [handleChangeGroup, { groupId, name: "Mine" }],
        [handleChangeGroup, { groupId, inactiveMonths: 1 }],
        [handleChangeGroup, { groupId, nextMemberId: sam.id }],
        [handleInvite, { groupId, on: true }],
        [handleInvite, { groupId, on: false }],
        [handleRemoveFromGroup, { groupId, memberId: ana.id }],
      ];
      for (const [handler, body] of attempts) expect(await errorOf(await call(handler, sam, body))).toEqual({ status: 403, code: "not_group_owner" });
      expect(await list(maya)).toEqual(before);
    });
  });

  describe("joining", () => {
    test("a wrong, expired and turned-off code get the same answer, and so does the one a new code replaced", async () => {
      const [maya, sam] = (await persons("Maya", "Sam")) as [Person, Person];
      const [expired, off, replaced] = [await start(maya, "A"), await start(maya, "B"), await start(maya, "C")];
      const codes = [await invite(maya, expired), await invite(maya, off), await invite(maya, replaced)];
      await pg.db.query("update invites set expires_at = $2 where group_id = $1", [expired, deps.now()]);
      expect((await call(handleInvite, maya, { groupId: off, on: false })).status).toBe(204);
      const fresh = await invite(maya, replaced);
      for (const code of [...codes, "33333333", "not a code", ""]) {
        expect(await errorOf(await join(sam, code)), code).toEqual({ status: 404, code: "invite_invalid" });
      }
      expect((await groupOf(await join(sam, fresh))).groupId).toBe(replaced);
    });

    test("a code lasts exactly 7 days, and works typed with a dash in lower case", async () => {
      const [maya, sam, ana] = (await persons("Maya", "Sam", "Ana")) as [Person, Person, Person];
      const code = await invite(maya, await start(maya));
      deps.clock.now = new Date(TEST_NOW.getTime() + 7 * DAY_MS - 1);
      await groupOf(await join(sam, `${code.slice(0, 4)}-${code.slice(4)}`.toLowerCase()));
      deps.clock.now = new Date(TEST_NOW.getTime() + 7 * DAY_MS);
      expect((await join(ana, code)).status).toBe(404);
    });

    test("a code for a group they're in opens it, even when it's full or they're at their limit", async () => {
      const all = await persons("A", "B", "C", "D", "E", "F", "G", "H", "Ana");
      const [a, b] = all as [Person, Person];
      const ana = all.at(-1)!;
      const { groupId, code } = await groupWith(a, ...all.slice(1, 8));
      await start(b);
      await start(b);
      expect((await groupOf(await join(b, code))).groupId).toBe(groupId);
      expect((await groupOf(await join(a, code))).youRunIt).toBe(true);
      expect(await count("memberships")).toBe(10);

      expect(await errorOf(await join(ana, code))).toEqual({ status: 409, code: "group_full" });
      // Someone goes: the same code works again.
      expect((await call(handleLeaveGroup, b, { groupId })).status).toBe(204);
      expect((await groupOf(await join(ana, code))).members).toHaveLength(8);
    });

    test("two people joining at once can't both take the last place", async () => {
      const all = await persons("A", "B", "C", "D", "E", "F", "G", "H", "I");
      const { code } = await groupWith(all[0]!, ...all.slice(1, 7));
      const statuses = (await Promise.all([join(all[7]!, code), join(all[8]!, code)])).map((r) => r.status);
      expect(statuses.sort()).toEqual([200, 409]);
      expect(await count("memberships")).toBe(8);
    });

    /** Runs `join` while another transaction holds the group and has done `sql`, which commits once `join` is waiting. */
    const joinDuring = async (who: Person, code: string, groupId: string, sql: string, values: unknown[]) => {
      const other = await pg.db.connect();
      try {
        await other.query("begin");
        await other.query("select 1 from groups where id = $1 for update", [groupId]);
        await other.query(sql, values);
        const joining = join(who, code);
        // Not from `other`: a transaction sees the same activity until it ends.
        await expect
          .poll(async () => (await pg.db.query("select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'")).rowCount)
          .toBe(1);
        await other.query("commit");
        return await joining;
      } finally {
        other.release();
      }
    };

    test("a join that waited sees what happened meanwhile: the last place taken, or the code turned off", async () => {
      const all = await persons("A", "B", "C", "D", "E", "F", "G", "H", "I");
      const { groupId, code } = await groupWith(all[0]!, ...all.slice(1, 7));
      const full = await joinDuring(all[8]!, code, groupId, "insert into memberships (group_id, member_id) values ($1, $2)", [groupId, all[7]!.id]);
      expect(await errorOf(full)).toEqual({ status: 409, code: "group_full" });
      await call(handleLeaveGroup, all[7]!, { groupId });
      const off = await joinDuring(all[8]!, code, groupId, "delete from invites where group_id = $1", [groupId]);
      expect(await errorOf(off)).toEqual({ status: 404, code: "invite_invalid" });
      expect(await count("memberships")).toBe(7);
    });

    test("one person can't get past 3 groups by joining, or starting, two at once", async () => {
      const [maya, ben, sam] = (await persons("Maya", "Ben", "Sam")) as [Person, Person, Person];
      const codes = [await invite(maya, await start(maya)), await invite(ben, await start(ben))] as [string, string];
      await start(sam);
      await start(sam);
      const joins = await Promise.all(codes.map((code) => join(sam, code)));
      expect(joins.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await errorOf(joins.find((r) => r.status === 409)!)).toEqual({ status: 409, code: "group_limit", groupLimit: 3 });
      expect(await list(sam)).toHaveLength(3);
      expect(await errorOf(await call(handleCreateGroup, sam, { name: "Four" }))).toEqual({ status: 409, code: "group_limit", groupLimit: 3 });

      await start(maya);
      const starts = await Promise.all([1, 2].map(() => call(handleCreateGroup, maya, { name: "Crew" })));
      expect(starts.map((r) => r.status).sort()).toEqual([201, 409]);
    });

    test("wrong codes run out per member and per address; codes that work don't count", async () => {
      deps = makeDeps({ groupsDb: pg.db, env: { GROUPS_JOIN_MEMBER_DAILY_LIMIT: "2", GROUPS_JOIN_ADDRESS_DAILY_LIMIT: "3" } });
      const [maya, sam, ana] = (await persons("Maya", "Sam", "Ana")) as [Person, Person, Person];
      const { code } = await groupWith(maya, sam);
      const from = (who: Person, typed: string, address: string) => call(handleJoinGroup, who, { code: typed }, { "x-real-ip": address });
      for (let i = 0; i < 5; i++) expect((await from(sam, code, "192.0.2.1")).status).toBe(200);
      for (let i = 0; i < 2; i++) expect((await from(sam, "33333333", "192.0.2.1")).status).toBe(404);
      // Refused before the code is looked at, a right one included.
      expect(await errorOf(await from(sam, code, "192.0.2.2"))).toMatchObject({ status: 429, code: "rate_limited", scope: "member" });
      expect((await from(ana, "33333333", "192.0.2.1")).status).toBe(404);
      expect(await errorOf(await from(ana, code, "192.0.2.1"))).toMatchObject({ status: 429, scope: "address" });
      expect((await from(ana, code, "192.0.2.2")).status).toBe(200);

      const kept = JSON.stringify([...(deps.memory as unknown as { values: Map<string, unknown> }).values]);
      expect(kept).toContain("groups-join-address:");
      expect(kept).not.toContain("192.0.2");
    });
  });

  describe("going", () => {
    test("a removed person can't use the old code, and a new one lets them back", async () => {
      const [maya, sam, ana] = (await persons("Maya", "Sam", "Ana")) as [Person, Person, Person];
      const { groupId, code } = await groupWith(maya, sam, ana);
      expect((await call(handleRemoveFromGroup, maya, { groupId, memberId: sam.id.toUpperCase() })).status).toBe(204);
      expect(await list(sam)).toEqual([]);
      expect((await list(maya))[0]?.members.map((m) => m.name)).toEqual(["Maya", "Ana"]);
      expect(await errorOf(await join(sam, code))).toEqual({ status: 404, code: "invite_invalid" });
      for (const memberId of [sam.id, maya.id, NOBODY]) {
        expect(await errorOf(await call(handleRemoveFromGroup, maya, { groupId, memberId }))).toEqual({ status: 404, code: "member_not_in_group" });
      }
      await groupOf(await join(sam, await invite(maya, groupId)));
    });

    test("leaving keeps the code on, unless whoever leaves ran the group", async () => {
      const [maya, sam, ana] = (await persons("Maya", "Sam", "Ana")) as [Person, Person, Person];
      const { groupId } = await groupWith(maya, sam, ana);
      expect((await call(handleLeaveGroup, ana, { groupId })).status).toBe(204);
      expect(await count("invites")).toBe(1);
      expect((await call(handleLeaveGroup, maya, { groupId })).status).toBe(204);
      expect(await count("invites")).toBe(0);
      expect((await call(handleLeaveGroup, sam, { groupId })).status).toBe(204);
      expect(await count("groups")).toBe(0);
    });

    test("out of their last group, by leaving or being removed, their stones and waves go; not before", async () => {
      const [maya, sam] = (await persons("Maya", "Sam")) as [Person, Person];
      const { groupId } = await groupWith(maya, sam);
      const other = await start(sam);
      const fill = async () => {
        await pg.db.query("insert into stones select unnest($1::uuid[]), '2026-11-01', 'logged' on conflict do nothing", [[maya.id, sam.id]]);
        await pg.db.query("insert into waves values ($1, $2, '2026-11-01'), ($2, $1, '2026-11-01') on conflict do nothing", [maya.id, sam.id]);
      };
      await fill();
      await call(handleLeaveGroup, sam, { groupId: other });
      expect([await count("stones"), await count("waves")]).toEqual([2, 2]);
      await call(handleRemoveFromGroup, maya, { groupId, memberId: sam.id });
      expect((await pg.db.query("select member_id from stones")).rows).toEqual([{ member_id: maya.id }]);
      expect(await count("waves")).toBe(0);
      await fill();
      await call(handleLeaveGroup, maya, { groupId });
      expect((await pg.db.query("select member_id from stones")).rows).toEqual([{ member_id: sam.id }]);
      expect(await count("members")).toBe(2);
    });

    const ways: [string, (who: Person, groupId: string) => Promise<unknown>][] = [
      ["leaving", (who, groupId) => call(handleLeaveGroup, who, { groupId })],
      ["deleting their data", (who) => deleteMember(pg.db, who.id)],
    ];
    test.each(ways)("handover by %s: to the person they picked, else the longest-standing", async (_, go) => {
      const [maya, sam, ana] = (await persons("Maya", "Sam", "Ana")) as [Person, Person, Person];
      const { groupId } = await groupWith(maya, sam, ana);
      await groupOf(await call(handleChangeGroup, maya, { groupId, nextMemberId: ana.id }));
      await go(maya, groupId);
      const [now] = await list(ana);
      expect(now).toMatchObject({ youRunIt: true, running: { inviteExpiresAt: null, nextMemberId: null, tookOver: true } });
      expect((await list(sam))[0]?.youRunIt).toBe(false);
      // Told once: until the app says it has.
      expect((await groupOf(await call(handleChangeGroup, ana, { groupId, tookOverSeen: true }))).running?.tookOver).toBe(false);

      // Ana makes no choice: Sam has been there longest.
      const ben = await person("Ben");
      tick();
      await groupOf(await join(ben, await invite(ana, groupId)));
      await go(ana, groupId);
      expect((await list(sam))[0]).toMatchObject({ youRunIt: true, running: { tookOver: true } });
    });

    test("a picked person who has since left isn't picked any more", async () => {
      const [maya, sam, ana] = (await persons("Maya", "Sam", "Ana")) as [Person, Person, Person];
      const { groupId } = await groupWith(maya, sam, ana);
      for (const nextMemberId of [NOBODY, maya.id]) {
        expect(await errorOf(await call(handleChangeGroup, maya, { groupId, nextMemberId }))).toEqual({ status: 404, code: "member_not_in_group" });
      }
      await groupOf(await call(handleChangeGroup, maya, { groupId, nextMemberId: ana.id }));
      await call(handleLeaveGroup, ana, { groupId });
      expect((await list(maya))[0]?.running?.nextMemberId).toBeNull();
      await groupOf(await call(handleChangeGroup, maya, { groupId, nextMemberId: sam.id }));
      expect((await groupOf(await call(handleChangeGroup, maya, { groupId, nextMemberId: null }))).running?.nextMemberId).toBeNull();
    });

    test("everyone joining, leaving, removing and deleting at once: no error, and never a group without someone in it running it", async () => {
      deps = makeDeps({ groupsDb: pg.db, env: { GROUPS_JOIN_ADDRESS_DAILY_LIMIT: "1000" } });
      for (let round = 0; round < 10; round++) {
        const all = await persons("A", "B", "C", "D", "E");
        const [a, b, c, d, e] = all as [Person, Person, Person, Person, Person];
        const one = await groupWith(a, b, c);
        const two = await groupWith(b, a, c);
        await groupOf(await call(handleChangeGroup, a, { groupId: one.groupId, nextMemberId: c.id }));
        const statuses = await Promise.all([
          call(handleLeaveGroup, a, { groupId: one.groupId }),
          call(handleLeaveGroup, b, { groupId: two.groupId }),
          call(handleRemoveFromGroup, a, { groupId: one.groupId, memberId: c.id }),
          call(handleRemoveFromGroup, b, { groupId: two.groupId, memberId: a.id }),
          join(d, one.code),
          join(e, two.code),
          deleteMember(pg.db, c.id).then(() => new Response()),
        ]);
        expect(Math.max(...statuses.map((r) => r.status))).toBeLessThan(500);
        const { rows } = await pg.db.query(
          "select 1 from groups g where not exists (select 1 from memberships m where m.group_id = g.id and m.member_id = g.owner_id)",
        );
        expect(rows).toEqual([]);
        await pg.db.query("truncate members, groups, memberships, invites, stones, waves, reports, bans, left_groups, push_devices");
      }
    });
  });

  describe("settings", () => {
    test("renaming ends a reset, and a change is all or nothing", async () => {
      const maya = await person();
      const groupId = await start(maya);
      await pg.db.query("update groups set name = 'Group', name_reset = true");
      expect((await call(handleChangeGroup, maya, { groupId, name: "Mine", nextMemberId: NOBODY })).status).toBe(404);
      expect((await call(handleChangeGroup, maya, { groupId, name: "fuck" })).status).toBe(422);
      expect((await pg.db.query("select name, name_reset from groups")).rows).toEqual([{ name: "Group", name_reset: true }]);
      expect((await groupOf(await call(handleChangeGroup, maya, { groupId, name: " Mine " }))).name).toBe("Mine");
      expect((await pg.db.query("select name_reset from groups")).rows).toEqual([{ name_reset: false }]);
      for (const change of [{ inactiveMonths: 0 }, { inactiveMonths: 4 }, { ownerId: maya.id }]) {
        expect((await call(handleChangeGroup, maya, { groupId, ...change })).status).toBe(400);
      }
    });

    test("a shorter time first says how many it would take out, and never who", async () => {
      const [maya, sam, ana, ben] = (await persons("Maya", "Sam", "Ana", "Ben")) as [Person, Person, Person, Person];
      const { groupId } = await groupWith(maya, sam, ana, ben);
      const seen = (who: Person, day: string) => pg.db.query("update members set last_seen_on = $2 where id = $1", [who.id, day]);
      const shorten = (extra: object = {}) => call(handleChangeGroup, maya, { groupId, inactiveMonths: 1, ...extra });
      // It's November 2: a month ago exactly is out, a day less isn't.
      await seen(sam, "2026-10-02");
      await seen(ana, "2026-10-03");
      const asked = await shorten();
      expect(await asked.clone().text()).not.toContain("Sam");
      expect(await errorOf(asked)).toEqual({ status: 409, code: "confirm_inactivity", wouldLeave: 1 });
      expect((await list(maya))[0]?.inactiveMonths).toBe(2);
      // More people than they agreed to: asked again.
      await seen(ben, "2026-09-20");
      expect(await errorOf(await shorten({ confirmedLeaving: 1 }))).toMatchObject({ wouldLeave: 2 });
      expect((await groupOf(await shorten({ confirmedLeaving: 2 }))).inactiveMonths).toBe(1);
      // Longer never asks, and nobody is taken out here: the daily clean-up does that.
      expect((await groupOf(await call(handleChangeGroup, maya, { groupId, inactiveMonths: 3 }))).members).toHaveLength(4);
    });
  });

  describe("what's kept and logged", () => {
    test("no code in the database, only its keyed hash; another key opens nothing", async () => {
      const [maya, sam] = (await persons("Maya", "Sam")) as [Person, Person];
      const code = await invite(maya, await start(maya));
      const { rows } = await pg.db.query<{ code_hash: Buffer; row: string }>("select code_hash, to_jsonb(i)::text as row from invites i");
      expect(rows[0]?.row).not.toContain(code);
      expect(rows[0]?.code_hash).toEqual(hashInviteCode(deps.config.groupsInviteKey!, code));
      const other = makeDeps({ groupsDb: pg.db, env: { GROUPS_INVITE_KEY: "another-key-that-is-long-enough-to-use" } });
      expect((await call(handleJoinGroup, sam, { code }, {}, other)).status).toBe(404);
    });

    test("without a usable key, invites fail instead of using a weak one", async () => {
      const maya = await person();
      const groupId = await start(maya);
      for (const key of ["", "short"]) {
        const on = makeDeps({ groupsDb: pg.db, env: { GROUPS_INVITE_KEY: key } });
        for (const [handler, body] of [[handleInvite, { groupId, on: true }], [handleJoinGroup, { code: "33333333" }]] as [Handler, unknown][]) {
          expect((await call(handler, maya, body, {}, on)).status).toBe(500);
          expect(on.logs.at(-1)).toMatchObject({ code: "server_error", reason: "config" });
        }
      }
    });

    test("two groups drawing the same code: the second gets another", async () => {
      const [maya, sam] = (await persons("Maya", "Sam")) as [Person, Person];
      const [one, two] = [await start(maya), await start(sam)];
      const [first, second] = [makeDeps({ groupsDb: pg.db }), makeDeps({ groupsDb: pg.db })]; // both draw the same bytes
      const codes: string[] = [];
      for (const [who, groupId, on] of [[maya, one, first], [sam, two, second]] as [Person, string, TestDeps][]) {
        codes.push(((await (await call(handleInvite, who, { groupId, on: true }, {}, on)).json()) as { code: string }).code);
      }
      expect(new Set(codes).size).toBe(2);
      expect(await count("invites")).toBe(2);
    });

    test("log lines have only the route, status, time and error code", async () => {
      const [maya, sam] = (await persons("Maya", "Sam")) as [Person, Person];
      const { groupId, code } = await groupWith(maya, sam);
      await call(handleChangeGroup, sam, { groupId, name: "Secret name" }, { "x-real-ip": "192.0.2.1" });
      await call(handleRemoveFromGroup, maya, { groupId, memberId: sam.id });
      await join(sam, code);
      await call(handleLeaveGroup, maya, { groupId });
      await list(maya);
      expect(new Set(deps.logs.map((entry) => entry.route)).size).toBe(7);
      for (const entry of deps.logs) expect(["code", "latencyMs", "reason", "route", "status"]).toEqual(expect.arrayContaining(Object.keys(entry)));
      const lines = JSON.stringify(deps.logs);
      for (const secret of [maya.id, sam.id, maya.secret, groupId, code, "Maya", "Crew", "Secret name", "192.0.2"]) expect(lines).not.toContain(secret);
    });
  });
});
