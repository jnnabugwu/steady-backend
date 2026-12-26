import { inTransaction, type GroupsDb, type Queryable } from "./db.js";
import { lockTogether } from "./groups.js";
import type { GroupId, MemberId } from "./ids.js";
import type { WaveExtra } from "./wave-extras.js";

export type WaveResult = { ok: true; isNew: boolean } | { ok: false; code: "member_not_in_group" };

/** One wave a day from one person to another in a group with them, however many groups they share. `isNew` is false if they'd already waved, and then what the first one carried stays. */
export function sendWave(
  db: GroupsDb,
  { from, to, day, sentWith }: { from: MemberId; to: MemberId; day: string; sentWith: WaveExtra | null },
): Promise<WaveResult> {
  return inTransaction<WaveResult>(db, async (client) => {
    if (!(await lockTogether(client, from, to))) return { ok: false, code: "member_not_in_group" };
    const { rowCount } = await client.query(
      "insert into waves (from_member_id, to_member_id, day, sent_with) values ($1, $2, $3, $4) on conflict do nothing",
      [from, to, day, sentWith],
    );
    return { ok: true, isNew: rowCount === 1 };
  });
}

/** Someone who waved, and the groups you're both in, the first you joined first. */
export interface WaveView {
  memberId: MemberId;
  name: string;
  groupIds: GroupId[];
  /** The id of the line or sticker that came with it. Not there for a plain wave. */
  with?: string;
}

/** Who waved at `memberId` on `day`. Only people still in a group with them. */
export async function listWaves(db: Queryable, memberId: MemberId, day: string): Promise<WaveView[]> {
  const { rows } = await db.query<{ id: MemberId; name: string; sent_with: string | null; group_ids: GroupId[] }>(
    `select m.id, m.name, w.sent_with, json_agg(mine.group_id order by mine.joined_at, mine.group_id) as group_ids
     from waves w
     join members m on m.id = w.from_member_id
     join memberships theirs on theirs.member_id = w.from_member_id
     join memberships mine on mine.group_id = theirs.group_id and mine.member_id = w.to_member_id
     where w.to_member_id = $1 and w.day = $2
     group by m.id, m.name, w.sent_with
     order by m.name, m.id`,
    [memberId, day],
  );
  return rows.map((row) => ({ memberId: row.id, name: row.name, groupIds: row.group_ids, ...(row.sent_with === null ? {} : { with: row.sent_with }) }));
}
