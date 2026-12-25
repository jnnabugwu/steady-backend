import { z } from "zod";
import { toBase64Url } from "../attest/bytes.js";
import { authenticateReply } from "../auth.js";
import { ConfigError, GROUPS_INVITE_KEY_MIN_LENGTH } from "../config.js";
import type { GroupsDeps } from "../deps.js";
import { authenticateMember, hashSecret, type MemberAuthResult } from "../groups/auth.js";
import { errorCode } from "../groups/db.js";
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
import { hashAddress, hashInviteCode, readInviteCode } from "../groups/invites.js";
import { groupLimit, INACTIVE_MONTHS } from "../groups/limits.js";
import { createMember, deleteMember, renameMember } from "../groups/members.js";
import { checkName, GROUP_NAME_MAX } from "../groups/name.js";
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
type GroupsLogFields = Pick<LogEntry, "code" | "reason">;

type Reject = (code: ErrorCode, reason?: string, limit?: LimitResult & { ok: false }) => Response;

/** The kill switch, the one log line and unexpected failures, the same for every groups endpoint. */
async function groupsRequest(
  route: GroupsRoute,
  deps: GroupsDeps,
  handle: (reject: Reject) => Promise<Response>,
  { evenWhenOff = false } = {},
): Promise<Response> {
  const started = Date.now();
  let fields: GroupsLogFields = {};
  const reject: Reject = (code, reason, limit) => {
    fields = { code, ...(reason === undefined ? {} : { reason }) };
    return jsonError(code, limit, HTTP_STATUS[code]);
  };
  let response: Response;
  try {
    response = deps.config.groupsEnabled || evenWhenOff ? await handle(reject) : reject("groups_disabled");
  } catch (error) {
    // The code only: a Postgres error's message and detail can quote a name.
    response = reject("server_error", error instanceof ConfigError ? "config" : (errorCode(error) ?? "unexpected"));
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
    let memberId: string;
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
  return groupsRequest("groups.me.update", deps, async (reject) => {
    const auth = await authenticateMember(request, deps);
    if (!auth.ok) return refuseMember(auth, reject);
    const limit = await checkMemberLimit(deps.store(), auth.memberId, deps.config, deps.now());
    if (!limit.ok) return reject("rate_limited", limit.scope, limit);
    const body = await readBody(request, MAX_BODY_BYTES);
    if (body === null) return reject("bad_request", "too_large");
    const parsed = parseNameBody(body);
    if (!parsed.ok) return reject(parsed.code, parsed.reason);
    // Deleted since the check above, from another device.
    if (!(await renameMember(deps.groupsDb(), auth.memberId, parsed.name))) {
      return reject("member_auth_failed", "credentials");
    }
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

/** Ids in a body: a UUID in any case, kept in lower case as Postgres gives them back. */
const Id = z.string().regex(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i).toLowerCase();
const GroupBody = z.strictObject({ groupId: Id });
const ChangeBody = z
  .strictObject({
    groupId: Id,
    name: z.string().optional(),
    inactiveMonths: z.literal(INACTIVE_MONTHS).optional(),
    nextMemberId: Id.nullable().optional(),
    tookOverSeen: z.literal(true).optional(),
    confirmedLeaving: z.int().min(0).optional(),
  });
const InviteBody = z.strictObject({ groupId: Id, on: z.boolean() });
const JoinBody = z.strictObject({ code: z.string() });
const RemoveBody = z.strictObject({ groupId: Id, memberId: Id });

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
  handle: (memberId: string, body: T, reject: Reject) => Promise<Response>,
): Promise<Response> {
  return groupsRequest(route, deps, async (reject) => {
    const auth = await authenticateMember(request, deps);
    if (!auth.ok) return refuseMember(auth, reject);
    const limit = await checkMemberLimit(deps.store(), auth.memberId, deps.config, deps.now());
    if (!limit.ok) return reject("rate_limited", limit.scope, limit);
    if (schema === null) return handle(auth.memberId, undefined as T, reject);
    const body = await readBody(request, MAX_BODY_BYTES);
    if (body === null) return reject("bad_request", "too_large");
    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
    } catch {
      return reject("bad_request", "json");
    }
    const parsed = schema.safeParse(json);
    return parsed.success ? handle(auth.memberId, parsed.data, reject) : reject("bad_request", "schema");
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

/** `GET /api/groups`: the groups you're in, and how many you can be in. */
export function handleListGroups(request: Request, deps: GroupsDeps): Promise<Response> {
  return memberRequest("groups.list", request, deps, null, async (memberId) =>
    jsonResponse(200, { groupLimit: groupLimit(), groups: await listGroups(deps.groupsDb(), memberId, deps.now()) }),
  );
}

/** `POST /api/groups` with `{name}`: starts a group. `201` with it. */
export function handleCreateGroup(request: Request, deps: GroupsDeps): Promise<Response> {
  return memberRequest("groups.create", request, deps, NameBody, async (memberId, body, reject) => {
    const checked = checkName(body.name, GROUP_NAME_MAX);
    if (!checked.ok) return reject("invalid_name", checked.reason);
    const result = await createGroup(deps.groupsDb(), memberId, checked.name, deps.now());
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

/** `POST /api/groups/join` with `{code}`. `200` with the group, also when they're already in it. */
export function handleJoinGroup(request: Request, deps: GroupsDeps): Promise<Response> {
  return memberRequest("groups.join", request, deps, JoinBody, async (memberId, body, reject) => {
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
        : await joinGroup(deps.groupsDb(), memberId, hashInviteCode(key, code), deps.now());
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
    const result = await removeFromGroup(deps.groupsDb(), ownerId, groupId, memberId);
    return result.ok ? noContent() : refuseChange(result.code, reject);
  });
}
