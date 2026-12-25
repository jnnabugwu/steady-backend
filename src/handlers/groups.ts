import { z } from "zod";
import { toBase64Url } from "../attest/bytes.js";
import { authenticateReply } from "../auth.js";
import { ConfigError } from "../config.js";
import type { GroupsDeps as Deps } from "../deps.js";
import { authenticateMember, hashSecret, type MemberAuthResult } from "../groups/auth.js";
import { errorCode } from "../groups/db.js";
import { createMember, deleteMember, renameMember } from "../groups/members.js";
import { checkName } from "../groups/name.js";
import { HTTP_STATUS, jsonError, jsonResponse, readBody, type ErrorCode } from "../http.js";
import type { GroupsRoute, LogEntry } from "../log.js";
import { checkMemberCreateLimits, checkMemberLimit, refundCounts, type LimitResult } from "../rate-limit.js";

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
  deps: Deps,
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
export function handleCreateMember(request: Request, deps: Deps): Promise<Response> {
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
export function handleRenameMember(request: Request, deps: Deps): Promise<Response> {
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
export function handleDeleteMember(request: Request, deps: Deps): Promise<Response> {
  return groupsRequest("groups.me.delete", deps, async (reject) => {
    const auth = await authenticateMember(request, deps);
    if (!auth.ok) return refuseMember(auth, reject);
    if (!(await deleteMember(deps.groupsDb(), auth.memberId))) return reject("member_auth_failed", "credentials");
    return noContent();
  }, { evenWhenOff: true });
}

const noContent = () => new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
