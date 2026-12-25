/**
 * The wire contract's shared pieces: error codes, their HTTP statuses, SSE
 * framing, and the JSON shape the attest, food and groups endpoints use. README.md, "API
 * contract", documents all of it for the app (steady#150, steady#151).
 */

export const ERROR_CODES = [
  "refusal",
  "rate_limited",
  "attestation_failed",
  "bad_request",
  "upstream_unavailable",
  "server_error",
  "coach_disabled",
  "not_subscribed",
  "device_limit",
  "groups_disabled",
  "member_auth_failed",
  "member_banned",
  "invalid_name",
  "group_not_found",
  "not_group_owner",
  "member_not_in_group",
  "group_limit",
  "group_full",
  "invite_invalid",
  "confirm_inactivity",
  "cron_auth_failed",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];

/** The HTTP status for an error answered before any reply has streamed. */
export const HTTP_STATUS: Record<ErrorCode, number> = {
  refusal: 200, // always mid-stream: the model's answer was a refusal
  rate_limited: 429,
  attestation_failed: 401,
  bad_request: 400,
  upstream_unavailable: 503,
  server_error: 500,
  coach_disabled: 503,
  not_subscribed: 402, // no verified subscription: the app shows the paywall
  device_limit: 403, // the subscription is in use on too many devices
  groups_disabled: 503,
  member_auth_failed: 401, // no such member, or not their secret: the app joins again
  member_banned: 403, // a secret banned in the last year: the app keeps it and offers no way back in
  invalid_name: 422, // the person can fix it: the app asks for another name
  group_not_found: 404, // no such group, or they aren't in it: never says which
  not_group_owner: 403, // only whoever runs the group can do this
  member_not_in_group: 404, // the person to remove or pick has already gone
  group_limit: 409, // they're in as many groups as they can be; comes with `groupLimit`
  group_full: 409, // the code works, but there's no place left
  invite_invalid: 404, // wrong, expired or turned off: never says which
  confirm_inactivity: 409, // the shorter time takes people out; comes with `wouldLeave`
  cron_auth_failed: 401, // the daily clean-up, asked for by anyone but Vercel's cron
};

export type StopReason = "end_turn" | "max_tokens";

export type CoachEvent =
  | { event: "snapshot"; data: { text: string } }
  | { event: "done"; data: { stopReason: StopReason } }
  | { event: "error"; data: { code: ErrorCode; retryAfter?: number; scope?: string } };

const encoder = new TextEncoder();

/** One SSE event: `event: <name>\ndata: <json>\n\n`. JSON has no raw newlines. */
export const encodeEvent = (e: CoachEvent): Uint8Array<ArrayBuffer> =>
  encoder.encode(`event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`);

export const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-store, no-transform",
  "x-accel-buffering": "no",
} as const;

/**
 * A stream that is only one `error` event: for errors before the reply.
 * `rate_limited` carries `retryAfter` and which limit was hit (`scope`).
 */
export function sseError(code: ErrorCode, limit?: { retryAfter: number; scope: string }): Response {
  const headers: Record<string, string> = { ...SSE_HEADERS };
  if (limit !== undefined) headers["retry-after"] = String(limit.retryAfter);
  const data = limit === undefined ? { code } : { code, retryAfter: limit.retryAfter, scope: limit.scope };
  return new Response(encodeEvent({ event: "error", data }), { status: HTTP_STATUS[code], headers });
}

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

export const jsonResponse = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

/**
 * The JSON endpoints' error shape: `{"error": {"code": ...}}`. Like
 * `sseError`, `rate_limited` carries `retryAfter` and `scope` (and a
 * `retry-after` header). `status` overrides the code's usual one.
 */
export function jsonError(
  code: ErrorCode,
  limit?: { retryAfter: number; scope: string },
  status: number = HTTP_STATUS[code],
): Response {
  const error = limit === undefined ? { code } : { code, retryAfter: limit.retryAfter, scope: limit.scope };
  const response = jsonResponse(status, { error });
  if (limit !== undefined) response.headers.set("retry-after", String(limit.retryAfter));
  return response;
}

/**
 * The request body, or `null` if it's larger than `maxBytes` (checked against
 * `content-length` first, then while reading, so a lying header can't get
 * past it).
 */
export async function readBody(request: Request, maxBytes: number): Promise<Uint8Array | null> {
  const declared = request.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) return null;
  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}
