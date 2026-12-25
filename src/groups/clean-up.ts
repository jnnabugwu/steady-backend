import { inTransaction, type GroupsDb, type Queryable } from "./db.js";
import { dayOf, oldestKept } from "./days.js";
import { lockMember, takeOut } from "./groups.js";
import type { GroupId, MemberId } from "./ids.js";
import { HANDLED_REPORT_KEPT_DAYS, MEMBER_KEPT_MONTHS } from "./limits.js";
import { deleteMember } from "./members.js";

/**
 * The daily clean-up (`GET /api/groups/clean-up`). Everything is worked out
 * from the dates in the database, so running it late, twice, or after missed
 * days does the same thing as running it on time.
 */

/** Under the function's 60 s `maxDuration`. What's left waits for the next day. */
const BUDGET_MS = 40_000;

export interface CleanUpOptions {
  /**
   * Whether to act on people who've been away. Not while Groups is switched
   * off: their requests are refused then, so they can't show they're here.
   */
  inactivity: boolean;
  budgetMs?: number;
}

/** Whether it got through everyone. Throws the first failure, after doing what it could. */
export async function cleanUp(db: GroupsDb, now: Date, { inactivity, budgetMs = BUDGET_MS }: CleanUpOptions): Promise<{ finished: boolean }> {
  const stopAt = performance.now() + budgetMs;
  const errors: unknown[] = [];
  let finished = true;
  // One failure mustn't keep the rest from being deleted, today and every day after.
  const attempt = async (work: () => Promise<unknown>) => {
    if (performance.now() >= stopAt) {
      finished = false;
      return;
    }
    try {
      await work();
    } catch (error) {
      errors.push(error);
    }
  };

  for (const [sql, value] of expired(now)) await attempt(() => inTransaction(db, (client) => client.query(sql, [value])));
  if (inactivity) {
    await attempt(async () => {
      for (const id of await longGone(db, now)) await attempt(() => deleteMember(db, id, { onlyIfGoneOn: now }));
    });
    await attempt(async () => {
      for (const id of await inactiveSomewhere(db, now)) await attempt(() => takeOutInactive(db, id, now));
    });
  }
  if (errors.length > 0) throw errors[0];
  return { finished };
}

/** What's past its time by date alone. */
const expired = (now: Date): [sql: string, value: string | Date][] => [
  ["delete from stones where day < $1", oldestKept(now)],
  ["delete from waves where day < $1", oldestKept(now)],
  ["delete from invites where expires_at <= $1", now],
  [`delete from reports where handled_on <= $1::date - ${HANDLED_REPORT_KEPT_DAYS}`, dayOf(now)],
  // The day `isBanned` stops counting it.
  ["delete from bans where banned_on <= $1::date - interval '1 year'", dayOf(now)],
  [`delete from left_groups where left_on <= $1::date - make_interval(months => ${MEMBER_KEPT_MONTHS})`, dayOf(now)],
];

async function longGone(db: Queryable, now: Date): Promise<MemberId[]> {
  const { rows } = await db.query<{ id: MemberId }>(
    "select id from members where last_seen_on <= $1::date - make_interval(months => $2) order by last_seen_on, id",
    [dayOf(now), MEMBER_KEPT_MONTHS],
  );
  return rows.map((row) => row.id);
}

async function inactiveSomewhere(db: Queryable, now: Date): Promise<MemberId[]> {
  const { rows } = await db.query<{ id: MemberId }>(
    `select id from members m where exists (
       select 1 from memberships t join groups g on g.id = t.group_id
       where t.member_id = m.id and m.last_seen_on <= $1::date - make_interval(months => g.inactive_months))
     order by last_seen_on, id`,
    [dayOf(now)],
  );
  return rows.map((row) => row.id);
}

/**
 * Takes someone out of each group whose time they've been away for, and notes
 * why, for the app to tell them. Asked again once their row is locked: they
 * may have opened Steady since the list was made.
 */
function takeOutInactive(db: GroupsDb, memberId: MemberId, now: Date): Promise<void> {
  return inTransaction(db, async (client) => {
    if (!(await lockMember(client, memberId))) return;
    const { rows } = await client.query<{ id: GroupId }>(
      `select g.id from groups g
       join memberships t on t.group_id = g.id
       join members m on m.id = t.member_id
       where m.id = $1 and m.last_seen_on <= $2::date - make_interval(months => g.inactive_months)
       order by g.id for update of g`,
      [memberId, dayOf(now)],
    );
    if (rows.length === 0) return;
    const groupIds = rows.map((row) => row.id);
    await client.query(
      `insert into left_groups (member_id, group_id, group_name, inactive_months, left_on)
       select $1, id, name, inactive_months, $3 from groups where id = any($2::uuid[])
       on conflict (member_id, group_id) do update
       set group_name = excluded.group_name, inactive_months = excluded.inactive_months, left_on = excluded.left_on`,
      [memberId, groupIds, dayOf(now)],
    );
    await takeOut(client, memberId, groupIds);
  });
}

/** A group someone was taken out of for being away, until they've been told. */
export interface LeftGroup {
  groupId: GroupId;
  name: string;
  /** How long they could be away. */
  inactiveMonths: number;
}

export async function listLeftGroups(db: Queryable, memberId: MemberId): Promise<LeftGroup[]> {
  const { rows } = await db.query<{ group_id: GroupId; group_name: string; inactive_months: number }>(
    "select group_id, group_name, inactive_months from left_groups where member_id = $1 order by left_on, group_id",
    [memberId],
  );
  return rows.map((row) => ({ groupId: row.group_id, name: row.group_name, inactiveMonths: row.inactive_months }));
}

/** The app has told them. */
export async function forgetLeftGroup(db: Queryable, memberId: MemberId, groupId: GroupId): Promise<void> {
  await db.query("delete from left_groups where member_id = $1 and group_id = $2", [memberId, groupId]);
}
