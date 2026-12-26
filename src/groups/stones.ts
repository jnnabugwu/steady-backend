import { inTransaction, type GroupsDb, type Queryable } from "./db.js";
import { FURTHEST_AHEAD } from "./days.js";
import { countGroups, lockMember, type DoneResult } from "./groups.js";
import type { GroupId, MemberId } from "./ids.js";

/** A skipped day is never sent, so there's no value for it. */
export const STONE_STATES = ["logged", "partial"] as const;
/** What each day has, by date. A day that isn't there has no stone. */
export type Stones = Record<string, (typeof STONE_STATES)[number]>;

/**
 * Makes the member's Friday to Thursday week exactly `days`, whatever was
 * stored. Someone in no group is refused: nobody could see their stones, and
 * leaving the last group has just deleted them.
 *
 * `wholeWeek` says they've agreed that friends see the whole week they join
 * in, which is kept (`readWeek`). Without it nothing changes: another of their
 * phones may still have the app from before it asked.
 */
export function replaceWeek(
  db: GroupsDb,
  memberId: MemberId,
  { start, days, wholeWeek = false }: { start: string; days: Stones; wholeWeek?: boolean },
): Promise<DoneResult> {
  return inTransaction<DoneResult>(db, async (client) => {
    // Locked, so two phones sending at once, or leaving meanwhile, take turns.
    if (!(await lockMember(client, memberId))) return { ok: false, code: "member_gone" };
    if ((await countGroups(client, memberId)) === 0) return { ok: false, code: "group_not_found" };
    if (wholeWeek) await client.query("update members set shares_whole_week = true where id = $1 and not shares_whole_week", [memberId]);
    await client.query("delete from stones where member_id = $1 and day between $2::date and $2::date + 6", [memberId, start]);
    await client.query("insert into stones (member_id, day, state) select $1, * from unnest($2::date[], $3::text[])", [
      memberId,
      Object.keys(days),
      Object.values(days),
    ]);
    return { ok: true };
  });
}

/** One member's week, as the others in the group see it. */
export interface MemberWeek {
  memberId: MemberId;
  name: string;
  days: Stones;
}

/**
 * Everyone's week in a group `memberId` is in, longest-standing first, or
 * `null` if they aren't in it.
 *
 * Each person's stones start on the Friday of the week they joined this group,
 * if they've agreed to that (`replaceWeek`), and otherwise on the day they
 * joined. Never earlier: stones they sent for another group stay out of it.
 *
 * The day they joined is by their own calendar. If the app didn't say which
 * day that was, it's the latest it could have been, the day in the time zone
 * furthest ahead: that can hide the joining day itself.
 */
export async function readWeek(db: Queryable, memberId: MemberId, groupId: GroupId, start: string): Promise<MemberWeek[] | null> {
  const { rows } = await db.query<{ id: MemberId; name: string; days: Stones }>(
    `select m.id, m.name,
       coalesce(json_object_agg(s.day::text, s.state order by s.day) filter (where s.day is not null), '{}') as days
     from memberships t
     join members m on m.id = t.member_id
     cross join lateral (
       select coalesce(t.joined_on, (t.joined_at at time zone 'UTC' + make_interval(hours => $4))::date) as day
     ) joined
     left join stones s on s.member_id = t.member_id
       and s.day between $3::date and $3::date + 6
       -- Postgres weeks start on Monday, 3 days after Friday.
       and s.day >= case when m.shares_whole_week then date_trunc('week', joined.day + 3)::date - 3 else joined.day end
     where t.group_id = $1 and exists (select 1 from memberships where group_id = $1 and member_id = $2)
     group by m.id, m.name, t.joined_at
     order by t.joined_at, m.id`,
    [groupId, memberId, start, FURTHEST_AHEAD],
  );
  return rows.length === 0 ? null : rows.map(({ id, name, days }) => ({ memberId: id, name, days }));
}
