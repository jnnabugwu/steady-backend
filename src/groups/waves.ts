import { inTransaction, type GroupsDb, type Queryable } from "./db.js";
import { lockTogether } from "./groups.js";
import type { GroupId, MemberId } from "./ids.js";

export type WaveResult = { ok: true; isNew: boolean } | { ok: false; code: "member_not_in_group" };

/** One wave a day from one person to another in a group with them, however many groups they share. `isNew` is false if they'd already waved. */
export function sendWave(db: GroupsDb, { from, to, day }: { from: MemberId; to: MemberId; day: string }): Promise<WaveResult> {
  return inTransaction<WaveResult>(db, async (client) => {
    if (!(await lockTogether(client, from, to))) return { ok: false, code: "member_not_in_group" };
    const { rowCount } = await client.query(
      "insert into waves (from_member_id, to_member_id, day) values ($1, $2, $3) on conflict do nothing",
      [from, to, day],
    );
    return { ok: true, isNew: rowCount === 1 };
  });
}

/** Someone who waved, and the groups you're both in, the first you joined first. */
export interface WaveView {
  memberId: MemberId;
  name: string;
  groupIds: GroupId[];
}

/** Who waved at `memberId` on `day`. Only people still in a group with them. */
export async function listWaves(db: Queryable, memberId: MemberId, day: string): Promise<WaveView[]> {
  const { rows } = await db.query<{ id: MemberId; name: string; group_ids: GroupId[] }>(
    `select m.id, m.name, json_agg(mine.group_id order by mine.joined_at, mine.group_id) as group_ids
     from waves w
     join members m on m.id = w.from_member_id
     join memberships theirs on theirs.member_id = w.from_member_id
     join memberships mine on mine.group_id = theirs.group_id and mine.member_id = w.to_member_id
     where w.to_member_id = $1 and w.day = $2
     group by m.id, m.name
     order by m.name, m.id`,
    [memberId, day],
  );
  return rows.map((row) => ({ memberId: row.id, name: row.name, groupIds: row.group_ids }));
}
