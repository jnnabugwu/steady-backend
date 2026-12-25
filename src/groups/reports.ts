import type pg from "pg";
import { inTransaction, type GroupsDb } from "./db.js";
import { isIn, lockMember, lockTogether } from "./groups.js";
import type { GroupId, MemberId } from "./ids.js";

/** Why someone reports a name. No free text, so a report can't collect private details. `reports.reason` checks them too. */
export const REPORT_REASONS = ["offensive_name", "impersonation", "bothering_me", "other"] as const;
export type ReportReason = (typeof REPORT_REASONS)[number];

/** All an email about a report may say. No name, member or group: those are read in the database. */
export interface ReportNotice {
  reportId: string;
  reason: ReportReason;
}

/** Tells Jordan about a report. */
export interface ReportNotifier {
  notify(report: ReportNotice): Promise<void>;
}

/** The function has to answer whether or not the email goes. */
const NOTIFY_TIMEOUT_MS = 2_000;

/** Whether the notifier was told. Never throws: the report is already stored. */
export async function tellNotifier(notifier: ReportNotifier | undefined, report: ReportNotice): Promise<boolean> {
  if (notifier === undefined) return false;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      notifier.notify(report).then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), NOTIFY_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** A member, or a group's name. */
export type ReportTarget = { memberId: MemberId } | { groupId: GroupId };

export type ReportResult =
  /** `reportId` is `null` if the same report from them is already waiting. */
  { ok: true; reportId: string | null } | { ok: false; code: "member_not_in_group" | "group_not_found" };

/** Stores a report, with the name as it is now. Only about someone in a group with `reporterId`, or a group they're in. */
export function createReport(db: GroupsDb, reporterId: MemberId, target: ReportTarget, reason: ReportReason, now: Date): Promise<ReportResult> {
  return inTransaction<ReportResult>(db, async (client) => {
    if ("memberId" in target) {
      if (!(await lockTogether(client, reporterId, target.memberId))) return { ok: false, code: "member_not_in_group" };
    } else if (!(await lockMember(client, reporterId)) || !(await isIn(client, target.groupId, reporterId))) {
      return { ok: false, code: "group_not_found" };
    }
    return { ok: true, reportId: await insertReport(client, reporterId, target, reason, now) };
  });
}

/** With the reporter's row locked, so tapping twice can't store two. */
async function insertReport(client: pg.PoolClient, reporterId: MemberId, target: ReportTarget, reason: ReportReason, now: Date): Promise<string | null> {
  const [column, table, id] = "memberId" in target ? ["member_id", "members", target.memberId] : ["group_id", "groups", target.groupId];
  const { rows } = await client.query<{ id: string }>(
    `insert into reports (reporter_id, ${column}, reason, reported_name, created_at)
     select $1, t.id, $3, t.name, $4 from ${table} t
     where t.id = $2 and not exists (
       select 1 from reports r
       where r.reporter_id = $1 and r.${column} = t.id and r.reason = $3 and r.reported_name = t.name and r.handled_on is null)
     returning id`,
    [reporterId, id, reason, now],
  );
  return rows[0]?.id ?? null;
}
