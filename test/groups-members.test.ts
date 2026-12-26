import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { replyClientData } from "../src/attest/assertion.js";
import { sha256, shortHash, toBase64, utf8 } from "../src/attest/bytes.js";
import { HEADERS } from "../src/auth.js";
import { appealCode, MEMBER_HEADERS } from "../src/groups/auth.js";
import { inTransaction } from "../src/groups/db.js";
import type { MemberId } from "../src/groups/ids.js";
import { deleteMember } from "../src/groups/members.js";
import { migrate } from "../src/groups/migrate.js";
import { handleChallenge, handleRegister } from "../src/handlers/attest.js";
import { handleCreateMember, handleDeleteMember, handleRenameMember } from "../src/handlers/groups.js";
import { handleReply } from "../src/handlers/reply.js";
import { createAttestFixture, type AttestFixture } from "./helpers/attest-fixtures.js";
import { chatBody, makeDeps, readSse, type TestDeps } from "./helpers/harness.js";
import { createTestDatabase, skipWithoutPostgres, type TestDatabase } from "./helpers/postgres.js";

const MEMBERS = "https://proxy.test/api/groups/members";
const ME = `${MEMBERS}/me`;

interface Credentials {
  memberId: MemberId;
  secret: string;
}

describe.skipIf(skipWithoutPostgres)("groups members (Postgres)", () => {
  let device: AttestFixture;
  let pg: TestDatabase;

  beforeAll(async () => {
    [device, pg] = await Promise.all([createAttestFixture(), createTestDatabase()]);
  });
  afterAll(() => pg?.drop());
  beforeEach(async () => {
    await pg.db.query("truncate members, groups, memberships, invites, stones, waves, reports, bans, left_groups, push_devices");
  });

  const depsWith = (env: Record<string, string> = {}): TestDeps =>
    makeDeps({ roots: [device.rootPem], groupsDb: pg.db, env });

  const createViaBypass = (deps: TestDeps, body: string = JSON.stringify({ name: "Maya" })) =>
    handleCreateMember(
      new Request(MEMBERS, { method: "POST", headers: { [HEADERS.devBypass]: "dev-token-for-tests" }, body }),
      deps,
    );

  const join = async (deps: TestDeps, name = "Maya"): Promise<Credentials> => {
    const response = await createViaBypass(deps, JSON.stringify({ name }));
    expect(response.status).toBe(201);
    return (await response.json()) as Credentials;
  };

  const headersOf = ({ memberId, secret }: { memberId: string; secret: string }) => ({
    [MEMBER_HEADERS.id]: memberId,
    [MEMBER_HEADERS.secret]: secret,
  });
  const rename = (deps: TestDeps, headers: Record<string, string>, body = JSON.stringify({ name: "Mina" })) =>
    handleRenameMember(new Request(ME, { method: "PATCH", headers, body }), deps);
  const remove = (deps: TestDeps, headers: Record<string, string>) =>
    handleDeleteMember(new Request(ME, { method: "DELETE", headers }), deps);

  const count = async (table: string): Promise<number> =>
    (await pg.db.query<{ n: number }>(`select count(*)::int as n from ${table}`)).rows[0]!.n;

  /** A group whose members joined a day apart, in order; the first runs it. */
  const makeGroup = (...memberIds: string[]): Promise<string> =>
    inTransaction(pg.db, async (client) => {
      const { rows } = await client.query<{ id: string }>("insert into groups (name, owner_id) values ('Crew', $1) returning id", [
        memberIds[0],
      ]);
      const groupId = rows[0]!.id;
      for (const [i, memberId] of memberIds.entries()) {
        await client.query("insert into memberships values ($1, $2, timestamptz '2026-10-01' + make_interval(days => $3))", [groupId, memberId, i]);
      }
      return groupId;
    });
  const ownerOf = async (groupId: string): Promise<string | undefined> =>
    (await pg.db.query<{ owner_id: string }>("select owner_id from groups where id = $1", [groupId])).rows[0]?.owner_id;

  // App Attest, the way a phone does it.
  const challengeFrom = async (deps: TestDeps): Promise<string> => {
    const response = await handleChallenge(new Request("https://proxy.test/api/attest/challenge"), deps);
    return ((await response.json()) as { challenge: string }).challenge;
  };
  const registerDevice = async (deps: TestDeps) => {
    const challenge = await challengeFrom(deps);
    const body = JSON.stringify({ keyId: device.keyId, attestation: toBase64(await device.attestation(challenge)), challenge });
    const response = await handleRegister(new Request("https://proxy.test/api/attest/register", { method: "POST", body }), deps);
    expect(response.status).toBe(204);
  };
  const signed = async (deps: TestDeps, url: string, body: string, counter: number, signedBody = body) => {
    const challenge = await challengeFrom(deps);
    return new Request(url, {
      method: "POST",
      headers: {
        [HEADERS.keyId]: device.keyId,
        [HEADERS.assertion]: toBase64(device.assertion(replyClientData(challenge, utf8(signedBody)), counter)),
        [HEADERS.challenge]: challenge,
      },
      body,
    });
  };

  describe("creating a member", () => {
    test("needs App Attest, and answers with an id and a 256-bit secret", async () => {
      const deps = depsWith();
      await registerDevice(deps);
      const response = await handleCreateMember(await signed(deps, MEMBERS, '{"name":" Maya "}', 1), deps);
      expect(response.status).toBe(201);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const created = (await response.json()) as Credentials;
      expect(Object.keys(created).sort()).toEqual(["memberId", "secret"]);
      expect(Buffer.from(created.secret, "base64url")).toHaveLength(32);

      const { rows } = await pg.db.query("select id, name, secret_hash from members");
      expect(rows).toEqual([{ id: created.memberId, name: "Maya", secret_hash: Buffer.from(sha256(utf8(created.secret))) }]);
    });

    test("without a valid assertion makes nobody", async () => {
      const deps = depsWith();
      await registerDevice(deps);
      const unsigned = new Request(MEMBERS, { method: "POST", body: '{"name":"Maya"}' });
      const tampered = await signed(deps, MEMBERS, '{"name":"Maya"}', 1, '{"name":"Mina"}');
      for (const request of [unsigned, tampered]) {
        const response = await handleCreateMember(request, deps);
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ error: { code: "attestation_failed" } });
      }
      expect(await count("members")).toBe(0);
    });

    test("refuses a malformed body (400) and a name that breaks the rules (422)", async () => {
      const deps = depsWith();
      for (const body of ["nope", "{}", '{"name":1}', '{"name":"Maya","keyId":"x"}', JSON.stringify({ name: "a".repeat(3000) })]) {
        expect((await createViaBypass(deps, body)).status).toBe(400);
      }
      const response = await createViaBypass(deps, '{"name":"fuck"}');
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ error: { code: "invalid_name" } });
      expect(deps.logs.at(-1)).toMatchObject({ code: "invalid_name", reason: "name_blocked" });
      expect(await count("members")).toBe(0);
    });

    test("is limited per device a day, and across all devices", async () => {
      const perDevice = depsWith({ GROUPS_CREATE_DAILY_LIMIT: "1" });
      await join(perDevice);
      const refused = await createViaBypass(perDevice);
      expect(refused.status).toBe(429);
      expect(await refused.json()).toEqual({ error: { code: "rate_limited", retryAfter: 43200, scope: "device" } });
      perDevice.clock.now = new Date("2026-11-03T00:00:01Z");
      await join(perDevice);

      const global = depsWith({ GROUPS_CREATE_GLOBAL_DAILY_LIMIT: "1" });
      await join(global);
      expect(await (await createViaBypass(global)).json()).toMatchObject({ error: { scope: "global" } });
    });

    test("a database failure doesn't use up the allowance, and logs only its code", async () => {
      const deps = depsWith({ GROUPS_CREATE_DAILY_LIMIT: "1" });
      await pg.db.query("alter table members rename to members_away");
      try {
        expect((await createViaBypass(deps)).status).toBe(500);
      } finally {
        await pg.db.query("alter table members_away rename to members");
      }
      expect(deps.logs.at(-1)).toEqual({
        route: "groups.members.create",
        status: 500,
        latencyMs: expect.any(Number) as number,
        code: "server_error",
        reason: "42P01",
      });
      await join(deps);
    });
  });

  describe("member auth", () => {
    test("a wrong secret, a missing member, a deleted member and missing headers all get the same answer", async () => {
      const deps = depsWith();
      const maya = await join(deps, "Maya");
      const sam = await join(deps, "Sam");
      const gone = await join(deps, "Gone");
      expect((await remove(deps, headersOf(gone))).status).toBe(204);

      const attempts: Record<string, Record<string, string>> = {
        "wrong secret": headersOf({ ...maya, secret: "A".repeat(43) }),
        "someone else's secret": headersOf({ ...maya, secret: sam.secret }),
        "no such member": headersOf({ ...maya, memberId: "00000000-0000-4000-8000-000000000000" }),
        "deleted member": headersOf(gone),
        "no headers": {},
        "no secret": { [MEMBER_HEADERS.id]: maya.memberId },
        "no id": { [MEMBER_HEADERS.secret]: maya.secret },
        "malformed id": headersOf({ ...maya, memberId: "' or true --" }),
        "malformed secret": headersOf({ ...maya, secret: "" }),
      };
      for (const [name, headers] of Object.entries(attempts)) {
        for (const response of [await rename(deps, headers), await remove(deps, headers)]) {
          expect(response.status, name).toBe(401);
          expect(await response.json(), name).toEqual({ error: { code: "member_auth_failed" } });
        }
      }
      const { rows } = await pg.db.query("select name from members order by name");
      expect(rows).toEqual([{ name: "Maya" }, { name: "Sam" }]);
    });

    test("a banned secret gets its own answer for a year, whatever id comes with it", async () => {
      const deps = depsWith();
      const [maya, sam] = [await join(deps, "Maya"), await join(deps, "Sam")];
      await pg.db.query("insert into bans select secret_hash, '2026-11-02', 'other' from members where id = $1", [maya.memberId]);
      await deleteMember(pg.db, maya.memberId);
      const code = appealCode(sha256(utf8(maya.secret)));

      for (const headers of [headersOf(maya), headersOf({ ...sam, secret: maya.secret })]) {
        for (const response of [await rename(deps, headers), await remove(deps, headers)]) {
          expect(response.status).toBe(403);
          expect(await response.json()).toEqual({ error: { code: "member_banned", appealCode: code } });
        }
      }
      expect(deps.logs.at(-1)).toMatchObject({ status: 403, code: "member_banned", reason: "banned" });
      expect(JSON.stringify(deps.logs)).not.toContain(code);
      expect(await count("bans")).toBe(1);
      // The banned id alone says nothing about a ban, and nobody else is affected.
      expect((await rename(deps, headersOf({ ...maya, secret: "A".repeat(43) }))).status).toBe(401);
      expect((await rename(deps, headersOf(sam))).status).toBe(204);

      deps.clock.now = new Date("2027-11-01T12:00:00Z");
      expect((await rename(deps, headersOf(maya))).status).toBe(403);
      deps.clock.now = new Date("2027-11-02T12:00:00Z");
      expect((await rename(deps, headersOf(maya))).status).toBe(401);
    });

    test("an appeal code is the first 40 bits of the hash, in letters that can't be misread", () => {
      const hash = (...start: number[]) => Uint8Array.from([...start, ...new Array<number>(32 - start.length).fill(0xff)]);
      expect(appealCode(hash(0, 0, 0, 0, 0))).toBe("0000-0000");
      expect(appealCode(hash())).toBe("ZZZZ-ZZZZ");
      expect(appealCode(hash(0x00, 0x44, 0x32, 0x14, 0xc7))).toBe("0123-4567");
    });

    test("the stored hash doesn't work as the secret", async () => {
      const deps = depsWith();
      const maya = await join(deps);
      const hash = Buffer.from(sha256(utf8(maya.secret))).toString("base64url");
      expect((await rename(deps, headersOf({ ...maya, secret: hash }))).status).toBe(401);
    });

    test("records the day a member was last here, only when it's really them", async () => {
      const deps = depsWith();
      const maya = await join(deps);
      const lastSeen = async () =>
        (await pg.db.query<{ day: string }>("select last_seen_on::text as day from members")).rows[0]?.day;
      deps.clock.now = new Date("2026-11-09T12:00:00Z");
      await rename(deps, headersOf({ ...maya, secret: "A".repeat(43) }));
      expect(await lastSeen()).toBe("2026-11-02");
      await rename(deps, headersOf(maya));
      expect(await lastSeen()).toBe("2026-11-09");
    });

    test("requests are limited per member, but deleting always works", async () => {
      const deps = depsWith({ GROUPS_MEMBER_DAILY_LIMIT: "1" });
      const [maya, sam] = [await join(deps, "Maya"), await join(deps, "Sam")];
      expect((await rename(deps, headersOf(maya))).status).toBe(204);
      const refused = await rename(deps, headersOf(maya));
      expect(refused.status).toBe(429);
      expect(await refused.json()).toMatchObject({ error: { scope: "member" } });
      expect((await rename(deps, headersOf(sam))).status).toBe(204);
      expect((await remove(deps, headersOf(maya))).status).toBe(204);
    });
  });

  test("PATCH changes only that member's name, by the same rules", async () => {
    const deps = depsWith();
    const [maya] = [await join(deps, "Maya"), await join(deps, "Sam")];
    expect((await rename(deps, headersOf(maya), '{"name":" Mina "}')).status).toBe(204);
    expect((await rename(deps, headersOf(maya), '{"name":"   "}')).status).toBe(422);
    expect((await rename(deps, headersOf(maya), "nope")).status).toBe(400);
    const { rows } = await pg.db.query("select name from members order by name");
    expect(rows).toEqual([{ name: "Mina" }, { name: "Sam" }]);
  });

  test("choosing a new name ends a reset; a refused one doesn't", async () => {
    const deps = depsWith();
    const maya = await join(deps);
    await pg.db.query("update members set name = 'Friend', name_reset = true");
    const state = async () => (await pg.db.query("select name, name_reset from members")).rows[0] as unknown;
    await rename(deps, headersOf(maya), '{"name":"fuck"}');
    expect(await state()).toEqual({ name: "Friend", name_reset: true });
    await rename(deps, headersOf(maya), '{"name":"Mina"}');
    expect(await state()).toEqual({ name: "Mina", name_reset: false });
  });

  describe("DELETE", () => {
    test("removes the member and everything of theirs, and nobody else's", async () => {
      const deps = depsWith();
      const [maya, sam, ana] = [await join(deps, "Maya"), await join(deps, "Sam"), await join(deps, "Ana")];
      const ids = [maya.memberId, sam.memberId, ana.memberId];
      await makeGroup(...ids);
      await pg.db.query("insert into stones select unnest($1::uuid[]), '2026-11-01', 'logged'", [ids]);
      await pg.db.query("insert into waves values ($1, $2, '2026-11-01'), ($2, $1, '2026-11-01'), ($2, $3, '2026-11-01')", ids);
      await pg.db.query("insert into reports (reporter_id, member_id, reason, reported_name) values ($1, $2, 'other', 'Sam'), ($2, $1, 'other', 'Maya')", ids.slice(0, 2));

      expect((await remove(deps, headersOf(maya))).status).toBe(204);
      expect(await count("members")).toBe(2);
      expect(await count("memberships")).toBe(2);
      expect(await count("stones")).toBe(2);
      expect(await count("waves")).toBe(1);
      // Their report of someone stays, without them in it.
      expect((await pg.db.query("select reporter_id, member_id from reports")).rows).toEqual([
        { reporter_id: null, member_id: sam.memberId },
      ]);
      const everything = JSON.stringify(await dumpTables());
      expect(everything).not.toContain(maya.memberId);
      expect(everything).not.toContain("Maya");
    });

    test("passes each group on to its longest-standing member, and deletes one left empty", async () => {
      const deps = depsWith();
      const [maya, sam, ana] = [await join(deps, "Maya"), await join(deps, "Sam"), await join(deps, "Ana")];
      const handedOver = await makeGroup(maya.memberId, ana.memberId, sam.memberId);
      const notTheirs = await makeGroup(sam.memberId, maya.memberId, ana.memberId);
      const alone = await makeGroup(maya.memberId);
      await pg.db.query("insert into invites (group_id, code_hash, expires_at) values ($1, $2, now())", [alone, Buffer.alloc(32)]);

      expect((await remove(deps, headersOf(maya))).status).toBe(204);
      expect(await ownerOf(handedOver)).toBe(ana.memberId);
      expect(await ownerOf(notTheirs)).toBe(sam.memberId);
      expect(await ownerOf(alone)).toBeUndefined();
      expect(await count("invites")).toBe(0);
    });

    test("everyone in the same groups deleting at once leaves nothing behind", async () => {
      const deps = depsWith({ GROUPS_CREATE_DAILY_LIMIT: "100" });
      for (let round = 0; round < 10; round++) {
        const ids: MemberId[] = [];
        for (const name of ["A", "B", "C", "D"]) ids.push((await join(deps, name)).memberId);
        await makeGroup(...ids);
        await makeGroup(...ids.toReversed());
        for (const from of ids) {
          await pg.db.query("insert into waves select $1, id, '2026-11-01' from unnest($2::uuid[]) id where id <> $1", [from, ids]);
        }
        expect(await Promise.all(ids.map((id) => deleteMember(pg.db, id)))).toEqual([true, true, true, true]);
        for (const table of ["members", "groups", "memberships", "waves"]) expect(await count(table), table).toBe(0);
      }
    });

    test("the same member deleted twice at once: one works, the other finds nobody", async () => {
      const deps = depsWith();
      const { memberId } = await join(deps);
      const results = await Promise.all([deleteMember(pg.db, memberId), deleteMember(pg.db, memberId)]);
      expect(results.sort()).toEqual([false, true]);
    });
  });

  describe("the kill switch", () => {
    test("turns everything but deleting off, without the database, and the coach stays on", async () => {
      const deps = makeDeps({ env: { GROUPS_ENABLED: "" } }); // no groups database at all
      for (const response of [await createViaBypass(deps), await rename(deps, {})]) {
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: { code: "groups_disabled" } });
      }
      const headers = { [HEADERS.devBypass]: "dev-token-for-tests" };
      const reply = new Request("https://proxy.test/api/coach/reply", { method: "POST", headers, body: chatBody() });
      expect((await handleReply(reply, deps)).status).toBe(200);
    });

    test("people can still delete their data when it's off, and a ban still stands", async () => {
      const on = depsWith();
      const [maya, sam] = [await join(on, "Maya"), await join(on, "Sam")];
      await pg.db.query("insert into bans select secret_hash, '2026-11-02', 'offensive_name' from members where id = $1", [sam.memberId]);
      await deleteMember(pg.db, sam.memberId);

      const off = depsWith({ GROUPS_ENABLED: "" });
      expect((await remove(off, headersOf({ ...maya, secret: "A".repeat(43) }))).status).toBe(401);
      expect((await remove(off, headersOf(maya))).status).toBe(204);
      expect(await count("members")).toBe(0);
      expect((await remove(off, headersOf(sam))).status).toBe(403);
      expect(await count("bans")).toBe(1);
    });

    test("the coach's own switch doesn't turn groups off", async () => {
      await join(depsWith({ COACH_ENABLED: "" }));
    });
  });

  /** Every row of every table, as JSON text (bytea comes out as hex). */
  const dumpTables = async (): Promise<{ table: string; row: string }[]> => {
    const { rows: tables } = await pg.db.query<{ name: string }>(
      "select table_name as name from information_schema.tables where table_schema = 'public'",
    );
    const dump: { table: string; row: string }[] = [];
    for (const { name } of tables) {
      const { rows } = await pg.db.query<{ row: string }>(`select to_jsonb(t)::text as row from ${name} t`);
      dump.push(...rows.map(({ row }) => ({ table: name, row })));
    }
    return dump;
  };

  describe("a member and an attest key are never together", () => {
    test("in no table, log line or Redis entry, though one phone uses both the coach and groups", async () => {
      const deps = depsWith();
      await registerDevice(deps);
      expect((await readSse(await handleReply(await signed(deps, "https://proxy.test/api/coach/reply", chatBody(), 1), deps))).at(-1)?.event).toBe("done");
      const response = await handleCreateMember(await signed(deps, MEMBERS, '{"name":"Maya"}', 2), deps);
      const maya = (await response.json()) as Credentials;
      await makeGroup(maya.memberId);
      await rename(deps, headersOf(maya), '{"name":"Mina"}');
      await rename(deps, headersOf({ ...maya, secret: "A".repeat(43) }));

      const forms = (text: string, bytes: Uint8Array) => [
        text,
        shortHash(text),
        ...[bytes, sha256(bytes), sha256(utf8(text))].flatMap((b) => [
          Buffer.from(b).toString("hex"),
          toBase64(b),
          Buffer.from(b).toString("base64url"),
        ]),
      ];
      const keyForms = [...forms(device.keyId, device.keyIdBytes), ...forms(toBase64(device.publicKeySpki), device.publicKeySpki)];
      const memberForms = ["Maya", "Mina", maya.secret, ...forms(maya.memberId, utf8(maya.memberId))];
      const holds = (text: string, any: string[]) => any.some((form) => text.includes(form));

      // The database: no trace of the key at all.
      const rows = await dumpTables();
      expect(rows.some(({ row }) => holds(row, memberForms))).toBe(true); // the check can see a member
      expect(rows.filter(({ row }) => holds(row, keyForms))).toEqual([]);

      // The logs: the key on the coach's line, no member on any, nothing extra on the groups lines.
      const lines = deps.logs.map((entry) => JSON.stringify(entry));
      expect(lines.some((line) => holds(line, keyForms))).toBe(true); // the check can see the key
      expect(lines.filter((line) => holds(line, memberForms))).toEqual([]);
      const groupsLogs = deps.logs.filter((entry) => entry.route.startsWith("groups."));
      expect(groupsLogs.map((entry) => ({ ...entry, latencyMs: 0 }))).toEqual([
        { route: "groups.members.create", status: 201, latencyMs: 0 },
        { route: "groups.me.update", status: 204, latencyMs: 0 },
        { route: "groups.me.update", status: 401, latencyMs: 0, code: "member_auth_failed", reason: "credentials" },
      ]);

      // Redis: daily counts by key and by member, never in one entry.
      const entries = [...(deps.memory as unknown as { values: Map<string, unknown> }).values].map((entry) => JSON.stringify(entry));
      expect(entries.some((entry) => holds(entry, memberForms))).toBe(true);
      expect(entries.filter((entry) => holds(entry, memberForms) && holds(entry, keyForms))).toEqual([]);
    });

    test("member creation logs no key when it's refused either", async () => {
      const deps = depsWith({ GROUPS_CREATE_DAILY_LIMIT: "1" });
      await registerDevice(deps);
      const bodies = ['{"name":"fuck"}', "{}", '{"name":"Maya"}', '{"name":"Maya"}'];
      for (const [i, body] of bodies.entries()) await handleCreateMember(await signed(deps, MEMBERS, body, i + 1), deps);
      await handleCreateMember(await signed(deps, MEMBERS, '{"name":"Maya"}', 1), deps); // a stale counter
      const logs = deps.logs.filter((entry) => entry.route === "groups.members.create");
      expect(logs.map((entry) => entry.status)).toEqual([422, 400, 201, 429, 401]);
      for (const entry of logs) {
        expect(["code", "latencyMs", "reason", "route", "status"]).toEqual(expect.arrayContaining(Object.keys(entry)));
      }
    });

    test("the columns are these: a new one needs a look at what it could link", async () => {
      const { rows } = await pg.db.query<{ name: string; columns: string }>(
        `select table_name as name, string_agg(column_name, ' ' order by ordinal_position) as columns
         from information_schema.columns where table_schema = 'public' group by table_name`,
      );
      expect(Object.fromEntries(rows.map(({ name, columns }) => [name, columns]))).toEqual({
        members: "id name secret_hash name_reset created_on last_seen_on wave_pushed_on shares_whole_week",
        groups: "id name owner_id name_reset created_at inactive_months next_owner_id handed_over",
        memberships: "group_id member_id joined_at joined_on",
        invites: "group_id code_hash created_at expires_at",
        stones: "member_id day state",
        waves: "from_member_id to_member_id day sent_with",
        reports: "id reporter_id member_id group_id reason reported_name created_at handled_on",
        bans: "secret_hash banned_on reason",
        push_devices: "token member_id environment time_zone registered_at",
        left_groups: "member_id group_id group_name inactive_months left_on",
        schema_migrations: "name applied_at",
      });
    });
  });

  describe("the schema", () => {
    test("migrations apply once, even when run twice at the same time", async () => {
      const fresh = await createTestDatabase({ migrated: false });
      try {
        const runs = await Promise.all([migrate(fresh.db), migrate(fresh.db)]);
        expect(runs.flat()).toEqual(["001_groups.sql", "002_group_settings.sql", "003_left_groups.sql", "004_joined_on.sql", "005_push_devices.sql", "006_whole_week.sql", "007_wave_extras.sql"]);
        expect(await migrate(fresh.db)).toEqual([]);
      } finally {
        await fresh.drop();
      }
    });

    test("refuses a skipped stone, a report reason not on the list, a second wave in a day, a wave to yourself and a group run by an outsider", async () => {
      const deps = depsWith();
      const [maya, sam] = [(await join(deps, "Maya")).memberId, (await join(deps, "Sam")).memberId];
      await expect(pg.db.query("insert into stones values ($1, '2026-11-01', 'skipped')", [maya])).rejects.toMatchObject({ code: "23514" });
      const wave = "insert into waves values ($1, $2, '2026-11-01')";
      await pg.db.query(wave, [maya, sam]);
      await expect(pg.db.query(wave, [maya, sam])).rejects.toMatchObject({ code: "23505" });
      await expect(pg.db.query(wave, [maya, maya])).rejects.toMatchObject({ code: "23514" });
      const report = "insert into reports (member_id, reason, reported_name) values ($1, $2, 'Maya')";
      await pg.db.query(report, [maya, "impersonation"]);
      await expect(pg.db.query(report, [maya, "free text"])).rejects.toMatchObject({ code: "23514" });
      await expect(
        pg.db.query("insert into bans values ($1, '2026-11-01', 'free text')", [Buffer.alloc(32)]),
      ).rejects.toMatchObject({ code: "23514" });
      const group = await makeGroup(maya);
      await expect(pg.db.query("update groups set owner_id = $1 where id = $2", [sam, group])).rejects.toMatchObject({ code: "23503" });
    });
  });
});
