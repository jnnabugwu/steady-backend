import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { sha256, toBase64Url, utf8 } from "../attest/bytes.js";
import { authenticateReply } from "../auth.js";
import { ConfigError, CRON_SECRET_MIN_LENGTH, GROUPS_INVITE_KEY_MIN_LENGTH } from "../config.js";
import type { GroupsDeps } from "../deps.js";
import { authenticateMember, hashSecret, type MemberAuthResult } from "../groups/auth.js";
import { cleanUp, forgetLeftGroup, listLeftGroups } from "../groups/clean-up.js";
import { checkWeek, checkWeekDays, Day, isTodaySomewhere, latestToday } from "../groups/days.js";
import { failureReason } from "../failure.js";
import {
  changeGroup,
  createGroup,
  createInvite,
  joinGroup,
  leaveGroup,
  listGroups,
  removeFromGroup,
  turnOffInvite,
  type Refusal,
} from "../groups/groups.js";
import { GroupId, MemberId } from "../groups/ids.js";
import { hashAddress, hashInviteCode, readInviteCode } from "../groups/invites.js";
import { groupLimit, INACTIVE_MONTHS } from "../groups/limits.js";
import { createMember, deleteMember, memberSince, renameMember, wasNameReset } from "../groups/members.js";
import { checkName, GROUP_NAME_MAX } from "../groups/name.js";
import { PUSH_ENVIRONMENTS } from "../groups/apns.js";
import { forgetDevice, isTimeZone, pushWave, registerDevice } from "../groups/push.js";
import { createReport, REPORT_REASONS, tellNotifier, type ReportTarget } from "../groups/reports.js";
import { readWeek, replaceWeek, STONE_STATES } from "../groups/stones.js";
import { WAVE_EXTRAS } from "../groups/wave-extras.js";
import { listWaves, sendWave } from "../groups/waves.js";
import { HTTP_STATUS, jsonError, jsonResponse, readBody, type ErrorCode } from "../http.js";
import type { GroupsRoute, LogEntry } from "../log.js";
import { checkJoinLimits, checkMemberCreateLimits, checkMemberLimit, refundCounts, utcDay, type LimitResult } from "../rate-limit.js";

/** A name in JSON, with room for escapes. */
const MAX_BODY_BYTES = 2 * 1024;

/**
 * All a groups line may say besides its route and timing. There's no field
 * for a member, and none for the attested key (`key`): the coach logs that
 * key's hash, so it must never appear next to anything about a group.
 */
type GroupsLogFields = Pick<LogEntry, "code" | "reason" | "alert">;

type Reject = (code: ErrorCode, reason?: string, limit?: LimitResult & { ok: false }) => Response;
/** Puts `alert` on the log line of a request that worked. */
type Alert = (alert: "report_not_emailed" | "clean_up_unfinished" | "wave_not_pushed", reason?: string) => void;

/** The kill switch, the one log line and unexpected failures, the same for every groups endpoint. */
async function groupsRequest(
  route: GroupsRoute,
  deps: GroupsDeps,
  handle: (reject: Reject, alert: Alert) => Promise<Response>,
  { evenWhenOff = false } = {},
): Promise<Response> {
  const started = Date.now();
  let fields: GroupsLogFields = {};
  const reject: Reject = (code, reason, limit) => {
    fields = { code, ...(reason === undefined ? {} : { reason }) };
    return jsonError(code, limit, HTTP_STATUS[code]);
  };
  const alert: Alert = (what, reason) => {
    fields = { alert: what, ...(reason === undefined ? {} : { reason }) };
  };
  let response: Response;
  try {
    response = deps.config.groupsEnabled || evenWhenOff ? await handle(reject, alert) : reject("groups_disabled");
  } catch (error) {
    response = reject("server_error", failureReason(error));
  }
  deps.log({ route, status: response.status, latencyMs: Date.now() - started, ...fields });
  return response;
}

/** A failed member check. A ban also says which code to quote in an appeal; it's never logged. */
function refuseMember(auth: MemberAuthResult & { ok: false }, reject: Reject): Response {
  const response = reject(auth.code, auth.reason);
  if (auth.appealCode === undefined) return response;
  return jsonResponse(response.status, { error: { code: auth.code, appealCode: auth.appealCode } });
}

const NameBody = z.strictObject({ name: z.string() });

type NameBodyResult = { ok: true; name: string } | { ok: false; code: ErrorCode; reason: string };

/** `{"name": "..."}`, with the name checked and trimmed. */
function parseNameBody(body: Uint8Array): NameBodyResult {
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    return { ok: false, code: "bad_request", reason: "json" };
  }
  const parsed = NameBody.safeParse(json);
  if (!parsed.success) return { ok: false, code: "bad_request", reason: "schema" };
  const checked = checkName(parsed.data.name);
  return checked.ok ? checked : { ok: false, code: "invalid_name", reason: checked.reason };
}

/**
 * `POST /api/groups/members` with `{name}`: makes a member and answers with
 * their id and secret, the only time the secret is ever sent. App Attest
 * guards it, as for the coach. The key is used for the check and a daily
 * count in Redis, then forgotten: never stored or logged with the member.
 */
export function handleCreateMember(request: Request, deps: GroupsDeps): Promise<Response> {
  return groupsRequest("groups.members.create", deps, async (reject) => {
    const body = await readBody(request, MAX_BODY_BYTES);
    if (body === null) return reject("bad_request", "too_large");
    const auth = await authenticateReply(request, body, deps);
    if (!auth.ok) return reject("attestation_failed", auth.reason);
    const parsed = parseNameBody(body);
    if (!parsed.ok) return reject(parsed.code, parsed.reason);

    const store = deps.store();
    const limit = await checkMemberCreateLimits(store, auth.subject, deps.config, deps.now());
    if (!limit.ok) return reject("rate_limited", limit.scope, limit);

    const secret = toBase64Url(deps.randomBytes(32));
    let memberId: MemberId;
    try {
      memberId = await createMember(deps.groupsDb(), parsed.name, hashSecret(secret), deps.now());
    } catch (error) {
      // Nobody was made, so it doesn't count. Best-effort, as for the coach.
      await refundCounts(store, limit.counted).catch(() => {});
      throw error;
    }
    return jsonResponse(201, { memberId, secret });
  });
}

/** `PATCH /api/groups/members/me` with `{name}`: changes the member's name everywhere. `204`. */
export function handleRenameMember(request: Request, deps: GroupsDeps): Promise<Response> {
  return memberRequest("groups.me.update", request, deps, NameBody, async (memberId, body, reject) => {
    const checked = checkName(body.name);
    if (!checked.ok) return reject("invalid_name", checked.reason);
    // Deleted since the check above, from another device.
    if (!(await renameMember(deps.groupsDb(), memberId, checked.name))) return reject("member_auth_failed", "credentials");
    return noContent();
  });
}

/**
 * `DELETE /api/groups/members/me`: deletes the member and everything they
 * sent (`deleteMember`). `204`. Not rate limited: it works once, and someone
 * over their limit can still delete their data. The kill switch doesn't stop
 * it either: people can always delete their data.
 */
export function handleDeleteMember(request: Request, deps: GroupsDeps): Promise<Response> {
  return groupsRequest("groups.me.delete", deps, async (reject) => {
    const auth = await authenticateMember(request, deps);
    if (!auth.ok) return refuseMember(auth, reject);
    if (!(await deleteMember(deps.groupsDb(), auth.memberId))) return reject("member_auth_failed", "credentials");
    return noContent();
  }, { evenWhenOff: true });
}

const noContent = () => new Response(null, { status: 204, headers: { "cache-control": "no-store" } });

const GroupBody = z.strictObject({ groupId: GroupId });
const ChangeBody = z
  .strictObject({
    groupId: GroupId,
    name: z.string().optional(),
    inactiveMonths: z.literal(INACTIVE_MONTHS).optional(),
    nextMemberId: MemberId.nullable().optional(),
    tookOverSeen: z.literal(true).optional(),
    confirmedLeaving: z.int().min(0).optional(),
  });
const InviteBody = z.strictObject({ groupId: GroupId, on: z.boolean() });
/** The date where they are, so their stones show from the day they join. Optional: without it that day can be hidden (`readWeek`). */
const today = Day.optional();
const StartBody = z.strictObject({ name: z.string(), today });
const JoinBody = z.strictObject({ code: z.string(), today });
/** A wrong clock mustn't show days from before they joined. */
const possibleToday = (day: string | undefined, deps: GroupsDeps): boolean => day === undefined || isTodaySomewhere(day, deps.now());
const RemoveBody = z.strictObject({ groupId: GroupId, memberId: MemberId });

/**
 * Everything the endpoints for people already in groups share: who is asking,
 * their daily limit, then the body. Ids and codes come in the body and never
 * in the URL, because Vercel's own request logs keep URLs.
 */
function memberRequest<T>(
  route: GroupsRoute,
  request: Request,
  deps: GroupsDeps,
  schema: z.ZodType<T> | null,
  handle: (memberId: MemberId, body: T, reject: Reject, alert: Alert) => Promise<Response>,
): Promise<Response> {
  return groupsRequest(route, deps, async (reject, alert) => {
    const auth = await authenticateMember(request, deps);
    if (!auth.ok) return refuseMember(auth, reject);
    const limit = await checkMemberLimit(deps.store(), auth.memberId, deps.config, deps.now());
    if (!limit.ok) return reject("rate_limited", limit.scope, limit);
    if (schema === null) return handle(auth.memberId, undefined as T, reject, alert);
    const body = await readBody(request, MAX_BODY_BYTES);
    if (body === null) return reject("bad_request", "too_large");
    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      return reject("bad_request", "json");
    }
    const parsed = schema.safeParse(json);
    return parsed.success ? handle(auth.memberId, parsed.data, reject, alert) : reject("bad_request", "schema");
  });
}

/** An error with a number the app needs next to its code. */
function rejectWith(code: ErrorCode, extra: Record<string, number>, reject: Reject): Response {
  return jsonResponse(reject(code).status, { error: { code, ...extra } });
}

function refuseChange(code: Refusal, reject: Reject): Response {
  // Deleted since the check, from another device.
  if (code === "member_gone") return reject("member_auth_failed", "credentials");
  if (code === "group_limit") return rejectWith(code, { groupLimit: groupLimit() }, reject);
  return reject(code);
}

function inviteKey(deps: GroupsDeps): string {
  const key = deps.config.groupsInviteKey;
  if (key === undefined || key.length < GROUPS_INVITE_KEY_MIN_LENGTH) throw new ConfigError("GROUPS_INVITE_KEY is missing or too short");
  return key;
}

/**
 * `GET /api/groups`: the groups you're in, and how many you can be in. Also
 * `leftGroups`, if you were taken out of any for being away and the app hasn't
 * said so yet, and `nameReset` if your name was changed after a report.
 */
export function handleListGroups(request: Request, deps: GroupsDeps): Promise<Response> {
  return memberRequest("groups.list", request, deps, null, async (memberId) => {
    const db = deps.groupsDb();
    const groups = await listGroups(db, memberId, deps.now());
    const leftGroups = await listLeftGroups(db, memberId);
    const since = await memberSince(db, memberId);
    return jsonResponse(200, {
      groupLimit: groupLimit(),
      groups,
      ...(since === null ? {} : { memberSince: since }),
      ...(leftGroups.length === 0 ? {} : { leftGroups }),
      ...((await wasNameReset(db, memberId)) ? { nameReset: true } : {}),
    });
  });
}

/** `POST /api/groups` with `{name, today}`: starts a group. `201` with it. */
export function handleCreateGroup(request: Request, deps: GroupsDeps): Promise<Response> {
  return memberRequest("groups.create", request, deps, StartBody, async (memberId, body, reject) => {
    if (!possibleToday(body.today, deps)) return reject("bad_request", "not_today");
    const checked = checkName(body.name, GROUP_NAME_MAX);
    if (!checked.ok) return reject("invalid_name", checked.reason);
    const result = await createGroup(deps.groupsDb(), memberId, checked.name, deps.now(), body.today);
    return result.ok ? jsonResponse(201, { group: result.group }) : refuseChange(result.code, reject);
  });
}

/** `PATCH /api/groups` with `{groupId}` and what to change: only for whoever runs it. `200` with the group. */
export function handleChangeGroup(request: Request, deps: GroupsDeps): Promise<Response> {
  return memberRequest("groups.change", request, deps, ChangeBody, async (memberId, { groupId, ...changes }, reject) => {
    if (changes.name !== undefined) {
      const checked = checkName(changes.name, GROUP_NAME_MAX);
      if (!checked.ok) return reject("invalid_name", checked.reason);
      changes.name = checked.name;
    }
    const result = await changeGroup(deps.groupsDb(), memberId, groupId, changes, deps.now());
    if (result.ok) return jsonResponse(200, { group: result.group });
    if (result.code === "confirm_inactivity") return rejectWith(result.code, { wouldLeave: result.wouldLeave }, reject);
    return refuseChange(result.code, reject);
  });
}

/**
 * `POST /api/groups/invite` with `{groupId, on}`: only for whoever runs it.
 * `on: true` makes a new code, `201`, the only time it's sent, and the old one
 * stops working. `on: false` turns it off, `204`.
 */
export function handleInvite(request: Request, deps: GroupsDeps): Promise<Response> {
  return memberRequest("groups.invite", request, deps, InviteBody, async (memberId, { groupId, on }, reject) => {
    if (!on) {
      const off = await turnOffInvite(deps.groupsDb(), memberId, groupId);
      return off.ok ? noContent() : refuseChange(off.code, reject);
    }
    const made = await createInvite(deps.groupsDb(), memberId, groupId, inviteKey(deps), (size) => deps.randomBytes(size), deps.now());
    return made.ok ? jsonResponse(201, { code: made.code, expiresAt: made.expiresAt.toISOString() }) : refuseChange(made.code, reject);
  });
}

/** `POST /api/groups/join` with `{code, today}`. `200` with the group, also when they're already in it. */
export function handleJoinGroup(request: Request, deps: GroupsDeps): Promise<Response> {
  return memberRequest("groups.join", request, deps, JoinBody, async (memberId, body, reject) => {
    if (!possibleToday(body.today, deps)) return reject("bad_request", "not_today");
    const key = inviteKey(deps);
    const store = deps.store();
    // Set by Vercel, which replaces whatever the caller sent.
    const address = request.headers.get("x-real-ip") ?? "none";
    const limit = await checkJoinLimits(store, memberId, hashAddress(key, address, utcDay(deps.now()).day), deps.config, deps.now());
    if (!limit.ok) return reject("rate_limited", limit.scope, limit);

    let wrongCode = false;
    try {
      const code = readInviteCode(body.code);
      const result = code === null
        ? { ok: false as const, code: "invite_invalid" as const }
        : await joinGroup(deps.groupsDb(), memberId, hashInviteCode(key, code), deps.now(), body.today);
      wrongCode = !result.ok && result.code === "invite_invalid";
      return result.ok ? jsonResponse(200, { group: result.group }) : refuseChange(result.code, reject);
    } finally {
      // Only wrong codes count. Best-effort, as for the coach.
      if (!wrongCode) await refundCounts(store, limit.counted).catch(() => {});
    }
  });
}

/** `POST /api/groups/leave` with `{groupId}`. `204`. */
export function handleLeaveGroup(request: Request, deps: GroupsDeps): Promise<Response> {
  return memberRequest("groups.leave", request, deps, GroupBody, async (memberId, { groupId }, reject) => {
    const result = await leaveGroup(deps.groupsDb(), memberId, groupId);
    return result.ok ? noContent() : refuseChange(result.code, reject);
  });
}

/** `POST /api/groups/remove` with `{groupId, memberId}`: only for whoever runs it. `204`. */
export function handleRemoveFromGroup(request: Request, deps: GroupsDeps): Promise<Response> {
  return memberRequest("groups.remove", request, deps, RemoveBody, async (ownerId, { groupId, memberId }, reject) => {
    const result = await removeFromGroup(deps.groupsDb(), { ownerId, groupId, memberId });
    return result.ok ? noContent() : refuseChange(result.code, reject);
  });
}

const StonesBody = z.strictObject({
  start: Day,
  days: z.record(Day, z.enum(STONE_STATES)),
  /** From apps whose consent screen says friends see the whole week, never the ones before. */
  wholeWeek: z.literal(true).optional(),
});
const WeekBody = z.strictObject({ groupId: GroupId, start: Day });
const WaveBody = z.strictObject({ memberId: MemberId, day: Day, with: z.enum(WAVE_EXTRAS).optional() });
const reason = z.enum(REPORT_REASONS);
const ReportBody = z.union([z.strictObject({ memberId: MemberId, reason }), z.strictObject({ groupId: GroupId, reason })]);

/**
 * `PUT /api/groups/stones` with `{start, days, wholeWeek}`: your Friday to
 * Thursday week, in place of what was stored. `204`. A day that isn't in `days`
 * has no stone.
 */
export function handleSendStones(request: Request, deps: GroupsDeps): Promise<Response> {
  return memberRequest("groups.stones", request, deps, StonesBody, async (memberId, { start, days, wholeWeek }, reject) => {
    const failure = checkWeekDays(start, Object.keys(days), deps.now());
    if (failure !== null) return reject("bad_request", failure);
    const result = await replaceWeek(deps.groupsDb(), memberId, { start, days, wholeWeek });
    return result.ok ? noContent() : refuseChange(result.code, reject);
  });
}

/** `POST /api/groups/week` with `{groupId, start}`: everyone's stones that week, each from when they joined (`readWeek`). */
export function handleReadWeek(request: Request, deps: GroupsDeps): Promise<Response> {
  return memberRequest("groups.week", request, deps, WeekBody, async (memberId, { groupId, start }, reject) => {
    const failure = checkWeek(start, deps.now());
    if (failure !== null) return reject("bad_request", failure);
    const members = await readWeek(deps.groupsDb(), memberId, groupId, start);
    return members === null ? reject("group_not_found") : jsonResponse(200, { start, members });
  });
}

/**
 * `POST /api/groups/waves` with `{memberId, day}`, your own today, and
 * optionally `with`, the id of a line or sticker. `204`, also
 * when you'd already waved, and whether or not they could be notified.
 */
export function handleWave(request: Request, deps: GroupsDeps): Promise<Response> {
  return memberRequest("groups.wave", request, deps, WaveBody, async (from, { memberId: to, day, with: sentWith = null }, reject, alert) => {
    if (!isTodaySomewhere(day, deps.now())) return reject("bad_request", "not_today");
    const result = await sendWave(deps.groupsDb(), { from, to, day, sentWith });
    if (!result.ok) return reject(result.code);
    const problem = result.isNew ? await pushWave(deps.groupsDb(), () => deps.pusher?.() ?? null, { from, to, sentWith }, deps.now()) : null;
    if (problem !== null) alert("wave_not_pushed", problem);
    return noContent();
  });
}

const token = z.string().regex(/^[0-9a-f]{64,200}$/i).toLowerCase();
const PushBody = z.discriminatedUnion("on", [
  z.strictObject({ on: z.literal(true), token, environment: z.enum(PUSH_ENVIRONMENTS), timeZone: z.string().max(64) }),
  z.strictObject({ on: z.literal(false), token }),
]);

/**
 * `POST /api/groups/push`: `{on: true, token, environment, timeZone}` sends this
 * device wave notifications, `{on: false, token}` stops them. `204`.
 */
export function handlePush(request: Request, deps: GroupsDeps): Promise<Response> {
  return memberRequest("groups.push", request, deps, PushBody, async (memberId, body, reject) => {
    if (!body.on) {
      await forgetDevice(deps.groupsDb(), memberId, body.token);
      return noContent();
    }
    if (!isTimeZone(body.timeZone)) return reject("bad_request", "time_zone");
    const result = await registerDevice(deps.groupsDb(), memberId, body, deps.now());
    return result.ok ? noContent() : refuseChange(result.code, reject);
  });
}

/** `GET /api/groups/waves?day=2026-12-24`: who waved at you that day. */
export function handleListWaves(request: Request, deps: GroupsDeps): Promise<Response> {
  return memberRequest("groups.waves", request, deps, null, async (memberId, _body, reject) => {
    const day = Day.safeParse(new URL(request.url).searchParams.get("day"));
    if (!day.success) return reject("bad_request", "schema");
    if (day.data > latestToday(deps.now())) return reject("bad_request", "future");
    return jsonResponse(200, { waves: await listWaves(deps.groupsDb(), memberId, day.data) });
  });
}

/** `POST /api/groups/report` with `{memberId, reason}` or `{groupId, reason}`. `204`, whether or not the email to Jordan went. */
export function handleReport(request: Request, deps: GroupsDeps): Promise<Response> {
  return memberRequest("groups.report", request, deps, ReportBody, async (reporterId, body, reject, alert) => {
    const target: ReportTarget = "memberId" in body ? { memberId: body.memberId } : { groupId: body.groupId };
    const result = await createReport(deps.groupsDb(), reporterId, target, body.reason, deps.now());
    if (!result.ok) return reject(result.code);
    const problem = result.reportId === null ? null : await tellNotifier(deps.reportNotifier, { reportId: result.reportId, reason: body.reason });
    if (problem !== null) alert("report_not_emailed", problem);
    return noContent();
  });
}

/** `POST /api/groups/left-seen` with `{groupId}`: the app has said why they're no longer in it. `204`, also when there was nothing to say. */
export function handleLeftSeen(request: Request, deps: GroupsDeps): Promise<Response> {
  return memberRequest("groups.left_seen", request, deps, GroupBody, async (memberId, { groupId }) => {
    await forgetLeftGroup(deps.groupsDb(), memberId, groupId);
    return noContent();
  });
}

/** Hashed first, so the comparison takes as long whatever was sent. */
const sameText = (a: string, b: string): boolean => timingSafeEqual(sha256(utf8(a)), sha256(utf8(b)));

/**
 * `GET /api/groups/clean-up`: Vercel's daily cron, and nobody else. `204`. It
 * runs with Groups switched off too, so data still goes when it should.
 */
export function handleCleanUp(request: Request, deps: GroupsDeps): Promise<Response> {
  return groupsRequest("groups.clean_up", deps, async (reject, alert) => {
    const secret = deps.config.cronSecret;
    if (secret === undefined || secret.length < CRON_SECRET_MIN_LENGTH) throw new ConfigError("CRON_SECRET is missing or too short");
    if (!sameText(request.headers.get("authorization") ?? "", `Bearer ${secret}`)) return reject("cron_auth_failed");
    const { finished } = await cleanUp(deps.groupsDb(), deps.now(), { inactivity: deps.config.groupsEnabled });
    if (!finished) alert("clean_up_unfinished");
    return noContent();
  }, { evenWhenOff: true });
}

export interface Endpoint {
  route: GroupsRoute;
  handle: (request: Request, deps: GroupsDeps) => Promise<Response>;
}

/**
 * The paths that share `api/groups/index.ts` instead of having a file each:
 * every file under `api/` is a function, and the Hobby plan allows 12. Each
 * path needs a rewrite in vercel.json (test/groups-api.test.ts checks).
 */
export const SHARED_ENDPOINTS: Record<string, Partial<Record<string, Endpoint>>> = {
  "/api/groups/stones": { PUT: { route: "groups.stones", handle: handleSendStones } },
  "/api/groups/week": { POST: { route: "groups.week", handle: handleReadWeek } },
  "/api/groups/waves": {
    GET: { route: "groups.waves", handle: handleListWaves },
    POST: { route: "groups.wave", handle: handleWave },
  },
  "/api/groups/report": { POST: { route: "groups.report", handle: handleReport } },
  "/api/groups/left-seen": { POST: { route: "groups.left_seen", handle: handleLeftSeen } },
  "/api/groups/push": { POST: { route: "groups.push", handle: handlePush } },
  "/api/groups/clean-up": { GET: { route: "groups.clean_up", handle: handleCleanUp } },
};
