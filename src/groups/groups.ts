import type pg from "pg";
import { errorCode } from "../failure.js";
import { inTransaction, type GroupsDb, type Queryable } from "./db.js";
import type { GroupId, MemberId } from "./ids.js";
import { deleteInvite, findInvite, hashInviteCode, newInviteCode, putInvite } from "./invites.js";
import { GROUP_SIZE, groupLimit } from "./limits.js";

/**
 * Groups and who is in them. Every change locks the row of the member who is
 * joining or going, then the group's (migrations/001_groups.sql), so two at
 * once can't both take the last place or pass someone's limit.
 */

/** A group as one of its members sees it. */
export interface GroupView {
  groupId: GroupId;
  name: string;
  /** Whether the person asking runs it. */
  youRunIt: boolean;
  inactiveMonths: number;
  /** Longest-standing first. */
  members: { memberId: MemberId; name: string; runsGroup: boolean }[];
  /** Only for whoever runs it: when the invite stops working (never its code), who takes over, whether to tell them they run it now, and whether its name was changed after a report. */
  running?: { inviteExpiresAt: string | null; nextMemberId: MemberId | null; tookOver: boolean; nameReset: boolean };
}

/** Why a change was refused. */
export type Refusal = "group_not_found" | "not_group_owner" | "group_limit" | "group_full" | "invite_invalid" | "member_not_in_group" | "member_gone";
export type GroupResult = { ok: true; group: GroupView } | { ok: false; code: Refusal };

const refuse = <C extends string>(code: C) => ({ ok: false as const, code });

/** The groups `memberId` is in, the first they joined first. Only `groupId`, if it's given. */
export async function listGroups(db: Queryable, memberId: MemberId, now: Date, groupId: GroupId | null = null): Promise<GroupView[]> {
  const { rows } = await db.query<{
    id: GroupId;
    name: string;
    owner_id: MemberId;
    inactive_months: number;
    next_owner_id: MemberId | null;
    handed_over: boolean;
    name_reset: boolean;
    expires_at: Date | null;
    members: { id: MemberId; name: string }[];
  }>(
    `select g.id, g.name, g.owner_id, g.inactive_months, g.next_owner_id, g.handed_over, g.name_reset, i.expires_at,
       (select json_agg(json_build_object('id', m.id, 'name', m.name) order by t.joined_at, m.id)
        from memberships t join members m on m.id = t.member_id where t.group_id = g.id) as members
     from memberships mine
     join groups g on g.id = mine.group_id
     left join invites i on i.group_id = g.id and i.expires_at > $2
     where mine.member_id = $1 and ($3::uuid is null or g.id = $3)
     order by mine.joined_at, g.id`,
    [memberId, now, groupId],
  );
  return rows.map((row) => ({
    groupId: row.id,
    name: row.name,
    youRunIt: row.owner_id === memberId,
    inactiveMonths: row.inactive_months,
    members: row.members.map(({ id, name }) => ({ memberId: id, name, runsGroup: id === row.owner_id })),
    ...(row.owner_id === memberId
      ? { running: { inviteExpiresAt: row.expires_at?.toISOString() ?? null, nextMemberId: row.next_owner_id, tookOver: row.handed_over, nameReset: row.name_reset } }
      : {}),
  }));
}

async function groupFor(db: Queryable, memberId: MemberId, groupId: GroupId, now: Date): Promise<GroupResult> {
  const group = (await listGroups(db, memberId, now, groupId))[0];
  if (group === undefined) throw new Error("no such membership");
  return { ok: true, group };
}

export const lockMember = async (client: pg.PoolClient, id: MemberId): Promise<boolean> =>
  (await client.query("select 1 from members where id = $1 for update", [id])).rowCount === 1;

/**
 * Locks two people's rows and says whether they're in a group together. Neither
 * can leave, or be removed, until the transaction ends. In id order, so two
 * people doing this to each other can't deadlock.
 */
export async function lockTogether(client: pg.PoolClient, one: MemberId, other: MemberId): Promise<boolean> {
  if (one === other) return false;
  await client.query("select 1 from members where id in ($1, $2) order by id for update", [one, other]);
  // Asked after the lock, so it sees whoever has just gone.
  const { rowCount } = await client.query(
    "select 1 from memberships a join memberships b using (group_id) where a.member_id = $1 and b.member_id = $2 limit 1",
    [one, other],
  );
  return rowCount === 1;
}

/** Locks the group if `memberId` is in it. A group they aren't in looks the same as one that doesn't exist. */
async function lockGroup(client: pg.PoolClient, groupId: GroupId, memberId: MemberId): Promise<{ ownerId: MemberId; inactiveMonths: number } | null> {
  const { rows } = await client.query<{ owner_id: MemberId; inactive_months: number }>(
    "select owner_id, inactive_months from groups where id = $1 for update",
    [groupId],
  );
  const group = rows[0];
  // Asked after the lock, so it sees whoever has just gone.
  if (group === undefined || !(await isIn(client, groupId, memberId))) return null;
  return { ownerId: group.owner_id, inactiveMonths: group.inactive_months };
}

export const isIn = async (db: Queryable, groupId: GroupId, memberId: MemberId): Promise<boolean> =>
  (await db.query("select 1 from memberships where group_id = $1 and member_id = $2", [groupId, memberId])).rowCount === 1;

const countMembers = async (db: Queryable, groupId: GroupId): Promise<number> =>
  (await db.query<{ n: number }>("select count(*)::int as n from memberships where group_id = $1", [groupId])).rows[0]?.n ?? 0;

export const countGroups = async (db: Queryable, memberId: MemberId): Promise<number> =>
  (await db.query<{ n: number }>("select count(*)::int as n from memberships where member_id = $1", [memberId])).rows[0]?.n ?? 0;

/** Makes a group run by `memberId`, its only member so far. `today` is the date where they are, if the app sent it. */
export function createGroup(db: GroupsDb, memberId: MemberId, name: string, now: Date, today?: string): Promise<GroupResult> {
  return inTransaction(db, async (client) => {
    if (!(await lockMember(client, memberId))) return refuse("member_gone");
    if ((await countGroups(client, memberId)) >= groupLimit()) return refuse("group_limit");
    const { rows } = await client.query<{ id: GroupId }>("insert into groups (name, owner_id, created_at) values ($1, $2, $3) returning id", [
      name,
      memberId,
      now,
    ]);
    const groupId = rows[0]!.id;
    await client.query("insert into memberships (group_id, member_id, joined_at, joined_on) values ($1, $2, $3, $4)", [groupId, memberId, now, today]);
    return groupFor(client, memberId, groupId, now);
  });
}

/** Joins the group a code opens. If they're already in it, answers with it. `today` as for `createGroup`. */
export function joinGroup(db: GroupsDb, memberId: MemberId, codeHash: Buffer, now: Date, today?: string): Promise<GroupResult> {
  return inTransaction(db, async (client) => {
    if (!(await lockMember(client, memberId))) return refuse("member_gone");
    const groupId = await findInvite(client, codeHash, now);
    if (groupId === null) return refuse("invite_invalid");
    await client.query("select 1 from groups where id = $1 for update", [groupId]);
    // Again with the lock: it may have been turned off, or the group deleted, while this waited.
    if ((await findInvite(client, codeHash, now)) !== groupId) return refuse("invite_invalid");
    if (await isIn(client, groupId, memberId)) return groupFor(client, memberId, groupId, now);
    if ((await countGroups(client, memberId)) >= groupLimit()) return refuse("group_limit");
    if ((await countMembers(client, groupId)) >= GROUP_SIZE) return refuse("group_full");
    await client.query("insert into memberships (group_id, member_id, joined_at, joined_on) values ($1, $2, $3, $4)", [groupId, memberId, now, today]);
    // They're back, so there's nothing to tell them about having gone.
    await client.query("delete from left_groups where member_id = $1 and group_id = $2", [memberId, groupId]);
    return groupFor(client, memberId, groupId, now);
  });
}

/** What whoever runs a group can change. Anything left out stays as it is. */
export interface GroupChanges {
  name?: string | undefined;
  inactiveMonths?: number | undefined;
  /** `null` for no choice. */
  nextMemberId?: MemberId | null | undefined;
  /** The app has told them they run it now. */
  tookOverSeen?: true | undefined;
  /** How many people they've been told a shorter time would take out. */
  confirmedLeaving?: number | undefined;
}

export type ChangeResult = GroupResult | { ok: false; code: "confirm_inactivity"; wouldLeave: number };

/** All of `changes`, or none. */
export function changeGroup(db: GroupsDb, memberId: MemberId, groupId: GroupId, changes: GroupChanges, now: Date): Promise<ChangeResult> {
  return inTransaction<ChangeResult>(db, async (client) => {
    const group = await lockGroup(client, groupId, memberId);
    if (group === null) return refuse("group_not_found");
    if (group.ownerId !== memberId) return refuse("not_group_owner");

    const { name, inactiveMonths, nextMemberId } = changes;
    if (nextMemberId != null && (nextMemberId === memberId || !(await isIn(client, groupId, nextMemberId)))) {
      return refuse("member_not_in_group");
    }
    if (inactiveMonths !== undefined && inactiveMonths < group.inactiveMonths) {
      const wouldLeave = await countInactive(client, groupId, inactiveMonths, now);
      // Asked again if it's more people than they agreed to.
      if (wouldLeave > (changes.confirmedLeaving ?? 0)) return { ok: false, code: "confirm_inactivity", wouldLeave };
    }

    // Choosing a name also ends a reset, as for a member's.
    if (name !== undefined) await client.query("update groups set name = $2, name_reset = false where id = $1", [groupId, name]);
    if (inactiveMonths !== undefined) await client.query("update groups set inactive_months = $2 where id = $1", [groupId, inactiveMonths]);
    if (nextMemberId !== undefined) await client.query("update groups set next_owner_id = $2 where id = $1", [groupId, nextMemberId]);
    if (changes.tookOverSeen) await client.query("update groups set handed_over = false where id = $1", [groupId]);
    return groupFor(client, memberId, groupId, now);
  });
}

/** How many of the group haven't opened Steady for `months`. */
async function countInactive(db: Queryable, groupId: GroupId, months: number, now: Date): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `select count(*)::int as n from memberships t join members m on m.id = t.member_id
     where t.group_id = $1 and m.last_seen_on <= $2::date - make_interval(months => $3)`,
    [groupId, now.toISOString().slice(0, 10), months],
  );
  return rows[0]?.n ?? 0;
}

export type InviteResult = { ok: true; code: string; expiresAt: Date } | { ok: false; code: Refusal };

/** A new code for the group. The old one stops working. */
export async function createInvite(
  db: GroupsDb,
  memberId: MemberId,
  groupId: GroupId,
  key: string,
  randomBytes: (size: number) => Uint8Array,
  now: Date,
): Promise<InviteResult> {
  for (let attempt = 1; ; attempt++) {
    const code = newInviteCode(randomBytes);
    try {
      return await inTransaction(db, async (client) => {
        const refused = await checkOwner(client, groupId, memberId);
        if (refused !== null) return refused;
        return { ok: true as const, code, expiresAt: await putInvite(client, groupId, hashInviteCode(key, code), now) };
      });
    } catch (error) {
      // Another group has the same code: about one in a hundred billion.
      if (attempt >= 3 || errorCode(error) !== "23505") throw error;
    }
  }
}

export type DoneResult = { ok: true } | { ok: false; code: Refusal };

export function turnOffInvite(db: GroupsDb, memberId: MemberId, groupId: GroupId): Promise<DoneResult> {
  return inTransaction(db, async (client) => {
    const refused = await checkOwner(client, groupId, memberId);
    if (refused !== null) return refused;
    await deleteInvite(client, groupId);
    return { ok: true as const };
  });
}

async function checkOwner(client: pg.PoolClient, groupId: GroupId, memberId: MemberId) {
  const group = await lockGroup(client, groupId, memberId);
  if (group === null) return refuse("group_not_found");
  return group.ownerId === memberId ? null : refuse("not_group_owner");
}

export function leaveGroup(db: GroupsDb, memberId: MemberId, groupId: GroupId): Promise<DoneResult> {
  return inTransaction(db, async (client) => {
    if (!(await lockMember(client, memberId))) return refuse("member_gone");
    if ((await lockGroup(client, groupId, memberId)) === null) return refuse("group_not_found");
    await takeOut(client, memberId, [groupId]);
    return { ok: true as const };
  });
}

/** Whoever runs the group takes someone else out of it. The invite stops working, so they can't come straight back. */
export function removeFromGroup(
  db: GroupsDb,
  { ownerId, groupId, memberId }: { ownerId: MemberId; groupId: GroupId; memberId: MemberId },
): Promise<DoneResult> {
  return inTransaction(db, async (client) => {
    const found = await lockMember(client, memberId);
    const refused = await checkOwner(client, groupId, ownerId);
    if (refused !== null) return refused;
    if (!found || memberId === ownerId || !(await isIn(client, groupId, memberId))) return refuse("member_not_in_group");
    await takeOut(client, memberId, [groupId]);
    await deleteInvite(client, groupId);
    return { ok: true as const };
  });
}

/**
 * Takes a member out of groups, however they're going. Their row and the
 * groups' must already be locked.
 *
 * A group they ran goes to the person they picked, or else its
 * longest-standing member; its invite stops working, so the new person decides
 * who joins. A group with nobody left is deleted. Out of their last group,
 * their stones, waves and push tokens are deleted.
 */
export async function takeOut(client: pg.PoolClient, memberId: MemberId, groupIds: readonly GroupId[]): Promise<void> {
  await client.query("delete from memberships where member_id = $1 and group_id = any($2::uuid[])", [memberId, groupIds]);
  await client.query("delete from groups g where id = any($1::uuid[]) and not exists (select 1 from memberships where group_id = g.id)", [groupIds]);
  await client.query(
    `with handed as (
       update groups g
       set owner_id = coalesce(
             next_owner_id,
             (select member_id from memberships where group_id = g.id order by joined_at, member_id limit 1)),
           next_owner_id = null,
           handed_over = true
       where owner_id = $1 and id = any($2::uuid[])
       returning id)
     delete from invites where group_id in (select id from handed)`,
    [memberId, groupIds],
  );
  if ((await countGroups(client, memberId)) > 0) return;
  await client.query("delete from stones where member_id = $1", [memberId]);
  await client.query("delete from waves where from_member_id = $1 or to_member_id = $1", [memberId]);
  await client.query("delete from push_devices where member_id = $1", [memberId]);
}
