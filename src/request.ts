import { authenticateReply, type AuthResult } from "./auth.js";
import type { AuthDeps, Deps } from "./deps.js";
import { readBody, type ErrorCode } from "./http.js";
import type { LogEntry } from "./log.js";
import { refundCounts, type LimitScope } from "./rate-limit.js";
import type { ProxyStore } from "./store/store.js";

/**
 * The steps a coach reply and a food estimate share. Each is a plain
 * function, and the handlers call them in order, so the order stays easy to
 * read. What differs on purpose stays in the handlers: how a reply is sent,
 * and whether a refusal counts.
 *
 * Groups doesn't use these. They log the attested key's hash, which must
 * never be on a groups line (`GroupsLogFields` in handlers/groups.ts).
 */

export interface RequestLog {
  started: number;
  /** What the request's one log line will say, filled in along the way. */
  fields: Partial<LogEntry>;
  /** Writes the line. Only the first call counts. */
  log: (status: number, extra?: Partial<LogEntry>) => void;
  /** Logs an error and answers with it. */
  reject: (code: ErrorCode, reason?: string, limit?: { retryAfter: number; scope: LimitScope }) => Response;
}

/** `respond` is the shape of the endpoint's errors. */
export function requestLog(
  route: "coach.reply" | "food.estimate",
  deps: Pick<Deps, "log">,
  respond: (code: ErrorCode, limit?: { retryAfter: number; scope: LimitScope }) => Response,
): RequestLog {
  const started = Date.now();
  const fields: Partial<LogEntry> = {};
  let logged = false;
  const log: RequestLog["log"] = (status, extra = {}) => {
    if (logged) return;
    logged = true;
    deps.log({ route, status, latencyMs: Date.now() - started, ...fields, ...extra });
  };
  return {
    started,
    fields,
    log,
    reject(code, reason, limit) {
      const response = respond(code, limit);
      log(response.status, { code, ...(reason === undefined ? {} : { reason }) });
      return response;
    },
  };
}

export type VerifiedBody =
  | { ok: true; auth: Extract<AuthResult, { ok: true }>; text: string }
  | { ok: false; code: ErrorCode; reason: string };

/** The body as text, once its size and App Attest have been checked, in that order. */
export async function readVerifiedBody(
  request: Request,
  maxBytes: number,
  deps: AuthDeps,
  fields: Partial<LogEntry>,
): Promise<VerifiedBody> {
  const body = await readBody(request, maxBytes);
  if (body === null) return { ok: false, code: "bad_request", reason: "too_large" };
  const auth = await authenticateReply(request, body, deps);
  if (!auth.ok) return { ok: false, code: "attestation_failed", reason: auth.reason };
  fields.key = auth.subject;
  try {
    return { ok: true, auth, text: new TextDecoder("utf-8", { fatal: true }).decode(body) };
  } catch {
    return { ok: false, code: "bad_request", reason: "utf8" };
  }
}

/**
 * Gives back what a request counted, at most once. Best-effort: a count not
 * given back costs the person one reply, and the reply's own failure is what
 * the app needs to hear about. `refunded` is logged only once it's done.
 */
export function refundOnce(store: ProxyStore, counted: string[], fields: Partial<LogEntry>): () => Promise<void> {
  let started = false;
  return async () => {
    if (started) return;
    started = true;
    try {
      await refundCounts(store, counted);
      fields.refunded = true;
    } catch {
      fields.refunded = false;
    }
  };
}
