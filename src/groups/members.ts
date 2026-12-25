import { inTransaction, type GroupsDb, type Queryable } from "./db.js";

/**
 * The `members` table. Nothing here takes an App Attest key: the caller has
 * already checked it, and it must never be stored with a member.
 */

/** The UTC day of `now`, `yyyy-mm-dd`. */
const dayOf = (now: Date) => now.toISOString().slice(0, 10);

/** Adds a member and returns their id. */
export async function createMember(db: Queryable, name: string, secretHash: Uint8Array, now: Date): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    "insert into members (name, secret_hash, created_on, last_seen_on) values ($1, $2, $3, $3) returning id",
    [name, Buffer.from(secretHash), dayOf(now)],
  );
  const id = rows[0]?.id;
  if (id === undefined) throw new Error("insert returned no row");
  return id;
}

/** The stored hash of a member's secret, or `null` for no such member. */
export async function getSecretHash(db: Queryable, id: string): Promise<Uint8Array | null> {
  const { rows } = await db.query<{ secret_hash: Buffer }>("select secret_hash from members where id = $1", [id]);
  return rows[0]?.secret_hash ?? null;
}

/** Records that the member made a request today. Writes at most once a day. */
export async function markSeen(db: Queryable, id: string, now: Date): Promise<void> {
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
export async function renameMember(db: Queryable, id: string, name: string): Promise<boolean> {
  return (await db.query("update members set name = $2, name_reset = false where id = $1", [id, name])).rowCount === 1;
}

/**
 * Deletes a member with their name, memberships, stones, and the waves they
 * sent and received. A group they ran passes to its longest-standing member,
 * or is deleted if nobody is left. `false` if the member no longer exists.
 */
export async function deleteMember(db: GroupsDb, id: string): Promise<boolean> {
  return inTransaction(db, async (client) => {
    // Lock order: migrations/001_groups.sql.
    const member = await client.query("select 1 from members where id = $1 for update", [id]);
    if (member.rowCount !== 1) return false;
    await client.query(
      `select 1 from groups where id in (select group_id from memberships where member_id = $1)
       order by id for update`,
      [id],
    );
    await client.query("delete from memberships where member_id = $1", [id]);
    await client.query(
      `update groups g
       set owner_id = (select member_id from memberships where group_id = g.id order by joined_at, member_id limit 1)
       where owner_id = $1 and exists (select 1 from memberships where group_id = g.id)`,
      [id],
    );
    // Whatever they still run has nobody left in it.
    await client.query("delete from groups where owner_id = $1", [id]);
    // Stones and waves go with the row (on delete cascade).
    await client.query("delete from members where id = $1", [id]);
    return true;
  });
}
