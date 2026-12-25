import type pg from "pg";
import { appealCode } from "./auth.js";
import { dayOf } from "./days.js";
import { inTransaction, type GroupsDb, type Queryable } from "./db.js";
import type { MemberId } from "./ids.js";
import { removeMember } from "./members.js";
import type { ReportReason } from "./reports.js";

/**
 * What Jordan can do about a report (steady docs/technical_decisions.md,
 * "Groups: privacy, reports and bans"). Only `scripts/reports.ts` calls these:
 * no endpoint does, and none should.
 *
 * Changing something takes what Jordan was shown (`nameNow`, `person`), and
 * does nothing if that has changed since.
 */

/** What a name becomes until they choose another. */
export const RESET_NAMES = { member: "Friend", group: "Group" } as const;

export interface ReportView {
  id: string;
  reason: ReportReason;
  createdAt: Date;
  /** `null` while it's waiting. */
  handledOn: string | null;
  about: "member" | "group";
  nameThen: string;
  nameNow: string;
  /** Who a ban would be for: the reported member, or whoever runs the reported group now. */
  person: { memberId: MemberId; name: string; groups: number; runs: number };
}

const REPORTS = `
  select r.id, r.reason, r.created_at, r.handled_on::text, r.reported_name, g.id is not null as is_group,
    coalesce(g.name, m.name) as name_now, m.id as member_id, m.name as member_name,
    (select count(*)::int from memberships where member_id = m.id) as groups,
    (select count(*)::int from groups where owner_id = m.id) as runs
  from reports r
  left join groups g on g.id = r.group_id
  join members m on m.id = coalesce(r.member_id, g.owner_id)`;

interface ReportRow {
  id: string;
  reason: ReportReason;
  created_at: Date;
  handled_on: string | null;
  reported_name: string;
  is_group: boolean;
  name_now: string;
  member_id: MemberId;
  member_name: string;
  groups: number;
  runs: number;
}

const toView = (row: ReportRow): ReportView => ({
  id: row.id,
  reason: row.reason,
  createdAt: row.created_at,
  handledOn: row.handled_on,
  about: row.is_group ? "group" : "member",
  nameThen: row.reported_name,
  nameNow: row.name_now,
  person: { memberId: row.member_id, name: row.member_name, groups: row.groups, runs: row.runs },
});

/** The reports waiting, oldest first. */
export async function listWaitingReports(db: Queryable): Promise<ReportView[]> {
  const { rows } = await db.query<ReportRow>(`${REPORTS} where r.handled_on is null order by r.created_at, r.id`);
  return rows.map(toView);
}

/** The report whose id starts with `start`, handled or not. `null` if there's none, or more than one. */
export async function findReport(db: Queryable, start: string): Promise<ReportView | null> {
  if (!/^[0-9a-f-]{4,36}$/i.test(start)) return null;
  const { rows } = await db.query<ReportRow>(`${REPORTS} where starts_with(r.id::text, $1) limit 2`, [start.toLowerCase()]);
  return rows.length === 1 ? toView(rows[0]!) : null;
}

/** `false` if it had already been handled, or is gone. The clean-up deletes it 30 days on. */
export async function dismissReport(db: Queryable, id: string, now: Date): Promise<boolean> {
  return (await db.query("update reports set handled_on = $2 where id = $1 and handled_on is null", [id, dayOf(now)])).rowCount === 1;
}

/**
 * Replaces the reported member's or group's name, which the app then asks them
 * to choose again. Also handles every other waiting report of the same name.
 * `false`, and nothing changes, if the name isn't `nameNow` any more.
 */
export function resetName(db: GroupsDb, { id, about, nameNow }: ReportView, now: Date): Promise<boolean> {
  const [table, column] = about === "member" ? ["members", "member_id"] : ["groups", "group_id"];
  return inTransaction(db, async (client) => {
    const { rows } = await client.query<{ id: string }>(
      `update ${table} set name = $3, name_reset = true
       where id = (select ${column} from reports where id = $1) and name = $2 returning id`,
      [id, nameNow, RESET_NAMES[about]],
    );
    if (rows[0] === undefined) return false;
    await client.query(
      `update reports set handled_on = $4 where handled_on is null and (id = $1 or (${column} = $2 and reported_name = $3))`,
      [id, rows[0].id, nameNow, dayOf(now)],
    );
    return true;
  });
}

/**
 * Bans `person` for the report's reason. They and everything they sent are
 * deleted, the groups they ran are handed on or deleted, and the invites of
 * every group they were in stop working. Only their secret's hash, the day
 * and the reason are kept. Reports about them go too.
 *
 * A report of a group's name stays, waiting if the name is still there.
 * `false`, and nothing changes, if `person` isn't who the report leads to any more.
 */
export function banPerson(db: GroupsDb, { id, person }: ReportView, now: Date): Promise<boolean> {
  return inTransaction(db, async (client) => {
    // Lock order: migrations/001_groups.sql. Someone joining a group waits here, then finds they're gone.
    const { rows } = await client.query<{ secret_hash: Buffer }>("select secret_hash from members where id = $1 for update", [person.memberId]);
    if (rows[0] === undefined) return false;
    await lockGroupsOf(client, person.memberId);
    // Asked with the groups locked, so nobody can be handed one meanwhile.
    const report = await client.query<{ reason: ReportReason }>(
      `select r.reason from reports r left join groups g on g.id = r.group_id
       where r.id = $1 and coalesce(r.member_id, g.owner_id) = $2`,
      [id, person.memberId],
    );
    if (report.rows[0] === undefined) return false;
    const groupIds = await removeMember(client, person.memberId);
    await client.query("delete from invites where group_id = any($1::uuid[])", [groupIds]);
    await client.query("insert into bans (secret_hash, banned_on, reason) values ($1, $2, $3)", [
      rows[0].secret_hash,
      dayOf(now),
      report.rows[0].reason,
    ]);
    await client.query(
      `update reports r set handled_on = $2 from groups g
       where r.id = $1 and r.handled_on is null and g.id = r.group_id and g.name <> r.reported_name`,
      [id, dayOf(now)],
    );
    return true;
  });
}

const lockGroupsOf = (client: pg.PoolClient, memberId: MemberId) =>
  client.query("select 1 from groups where id in (select group_id from memberships where member_id = $1) order by id for update", [memberId]);

export interface BanView {
  secretHash: Buffer;
  bannedOn: string;
  reason: ReportReason;
}

/** The ban whose code someone quoted, however they typed it. `null` if there's none, or more than one. */
export async function findBan(db: Queryable, typed: string): Promise<BanView | null> {
  // The letters the code's alphabet leaves out, as what they look like.
  const code = typed.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  const { rows } = await db.query<{ secret_hash: Buffer; banned_on: string; reason: ReportReason }>(
    "select secret_hash, banned_on::text, reason from bans",
  );
  const found = rows.filter((row) => appealCode(row.secret_hash).replace("-", "") === code);
  if (found.length !== 1) return null;
  return { secretHash: found[0]!.secret_hash, bannedOn: found[0]!.banned_on, reason: found[0]!.reason };
}

/** They can join Steady's groups again, as a new member: what they had was deleted. */
export async function liftBan(db: Queryable, { secretHash }: BanView): Promise<boolean> {
  return (await db.query("delete from bans where secret_hash = $1", [secretHash])).rowCount === 1;
}
