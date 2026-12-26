import type pg from "pg";
import { inTransaction, type GroupsDb, type Queryable } from "./db.js";
import { dayOf } from "./days.js";
import type { GroupId, MemberId } from "./ids.js";
import { takeOut } from "./groups.js";
import { MEMBER_KEPT_MONTHS } from "./limits.js";

/**
 * The `members` table. Nothing here takes an App Attest key: the caller has
 * already checked it, and it must never be stored with a member.
 */

/** Adds a member and returns their id. */
export async function createMember(db: Queryable, name: string, secretHash: Uint8Array, now: Date): Promise<MemberId> {
  const { rows } = await db.query<{ id: MemberId }>(
    "insert into members (name, secret_hash, created_on, last_seen_on) values ($1, $2, $3, $3) returning id",
    [name, Buffer.from(secretHash), dayOf(now)],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error("insert returned no row");
  return id;
}

/** The stored hash of a member's secret, or `null` for no such member. */
export async function getSecretHash(db: Queryable, id: MemberId): Promise<Uint8Array | null> {
  const { rows } = await db.query<{ secret_hash: Buffer }>("select secret_hash from members where id = $1", [id]);
  return rows[0]?.secret_hash ?? null;
}

/** Records that the member made a request today. Writes at most once a day. */
export async function markSeen(db: Queryable, id: MemberId, now: Date): Promise<void> {
  await db.query("update members set last_seen_on = $2 where id = $1 and last_seen_on < $2", [id, dayOf(now)]);
}

/** Whether this secret was banned in the last year. */
export async function isBanned(db: Queryable, secretHash: Uint8Array, now: Date): Promise<boolean> {
  const { rowCount } = await db.query(
    "select 1 from bans where secret_hash = $1 and banned_on > $2::date - interval '1 year'",
    [Buffer.from(secretHash), dayOf(now)],
  );
  return rowCount === 1;
}

/** Also ends a name reset: they've chosen another. `false` if the member no longer exists. */
export async function renameMember(db: Queryable, id: MemberId, name: string): Promise<boolean> {
  return (await db.query("update members set name = $2, name_reset = false where id = $1", [id, name])).rowCount === 1;
}

/**
 * Deletes a member with their name, memberships, stones, and the waves they
 * sent and received. Groups they ran are handed on (`takeOut`). `false` if
 * the member no longer exists, or, with `onlyIfGoneOn`, if by that day they
 * hadn't been away long enough for the clean-up to delete them.
 */
export async function deleteMember(db: GroupsDb, id: MemberId, { onlyIfGoneOn }: { onlyIfGoneOn?: Date } = {}): Promise<boolean> {
  return inTransaction(db, async (client) => {
    // Lock order: migrations/001_groups.sql.
    const member = await client.query(
      `select 1 from members
       where id = $1 and ($2::date is null or last_seen_on <= $2::date - make_interval(months => $3)) for update`,
      [id, onlyIfGoneOn === undefined ? null : dayOf(onlyIfGoneOn), MEMBER_KEPT_MONTHS],
    );
    if (member.rowCount !== 1) return false;
    await removeMember(client, id);
    return true;
  });
}

/** `deleteMember`, in a transaction that has their row locked. The groups they were in. */
export async function removeMember(client: pg.PoolClient, id: MemberId): Promise<GroupId[]> {
  const { rows } = await client.query<{ id: GroupId }>(
    `select id from groups where id in (select group_id from memberships where member_id = $1)
     order by id for update`,
    [id],
  );
  const groupIds = rows.map((row) => row.id);
  await takeOut(client, id, groupIds);
  await client.query("delete from members where id = $1", [id]);
  return groupIds;
}

/**
 * The day they first used Groups, in UTC. It outlasts leaving a group, so the
 * app counts the stones that unlock stickers from it.
 */
export async function memberSince(db: Queryable, id: MemberId): Promise<string | null> {
  const { rows } = await db.query<{ day: string }>("select created_on::text as day from members where id = $1", [id]);
  return rows[0]?.day ?? null;
}

/** Whether their name was changed after a report, and they haven't chosen another. */
export async function wasNameReset(db: Queryable, id: MemberId): Promise<boolean> {
  return (await db.query("select 1 from members where id = $1 and name_reset", [id])).rowCount === 1;
}
