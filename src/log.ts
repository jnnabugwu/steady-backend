/**
 * Metadata-only logging: one JSON line per request.
 *
 * The fields are fixed by `LogEntry`, so nothing else can reach the logs: no
 * request or response bodies, no week context, no turns, no meal text, photo
 * or estimate, no raw key id (only `shortHash`), and no upstream error
 * message (those can quote a request).
 */

/**
 * The groups endpoints. Their lines never carry a name, a secret, an invite
 * code or a member or group id, and never `key`: the coach's lines have it, and the two together would
 * tie coach use to a named person (`GroupsLogFields` in handlers/groups.ts).
 */
export type GroupsRoute =
  | "groups.members.create"
  | "groups.me.update"
  | "groups.me.delete"
  | "groups.list"
  | "groups.create"
  | "groups.change"
  | "groups.invite"
  | "groups.join"
  | "groups.leave"
  | "groups.remove"
  | "groups.stones"
  | "groups.week"
  | "groups.wave"
  | "groups.waves"
  | "groups.report"
  | "groups.left_seen"
  | "groups.push"
  | "groups.clean_up";

export interface LogEntry {
  route: "attest.challenge" | "attest.register" | "coach.reply" | "food.estimate" | GroupsRoute;
  status: number;
  latencyMs: number;
  /** The error code sent to the app, if any. */
  code?: string;
  /** Why attestation or validation failed, from a fixed set (no input echoed). */
  reason?: string;
  /** The coach's session kind, or the food estimate's: `photo` or `described`. */
  kind?: string;
  /** `shortHash` of the key id, or `dev-bypass`. Never on a groups line. */
  key?: string;
  stopReason?: string | null;
  refusalCategory?: string | null;
  /** The model that served the reply (differs from Opus 5.5 after a fallback). */
  model?: string;
  fallback?: boolean;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /**
   * From the request's start to calling Anthropic: reading the body, Redis
   * (challenge, key, counter, daily counts) and verification. With
   * `firstTextMs`, splits a slow start between the proxy and Anthropic.
   */
  preStreamMs?: number;
  /** From calling Anthropic to the first snapshot. */
  firstTextMs?: number;
  /** The food estimate's call to Anthropic, start to finish (not streamed). */
  upstreamMs?: number;
  /** The upstream error's class and status, e.g. `RateLimitError 429`. */
  upstreamError?: string;
  /** The app cancelled the stream. */
  cancelled?: boolean;
  /**
   * What the subscription check found: `verified`, `none` (no proof sent),
   * `bypass`, `device_limit`, `store_not_entitled` (the store's recheck said
   * not entitled: refunded, expired or in billing retry), or why a proof didn't count (`SubscriptionFailure`).
   */
  subscription?: string;
  /** `shortHash` of the subscription id. Never the transaction id itself. */
  sub?: string;
  /** The verified subscription's environment: `production` or `sandbox`. */
  subEnv?: string;
  /**
   * The daily store recheck, when it ran: `entitled`, `not_entitled`,
   * `unknown` (the store didn't answer), `not_configured` (no In-App
   * Purchase key in this deployment), `in_flight` (another request was
   * already asking) or `cache_error` (Redis failed). The last three let the
   * signed transaction decide.
   */
  recheck?: string;
  /**
   * Something to look at, from a fixed list: `global_daily_limit` (a
   * subscriber's request went past it), `report_not_emailed` (a report is in the
   * database and no email went; `reason` says why), `clean_up_unfinished` (it ran out of time) or
   * `wave_not_pushed` (the wave is stored and its notification didn't go;
   * `reason` says why, with Apple's own error code if there was one).
   */
  alert?: string;
  /**
   * A food estimate's `requestId`, as `checkFoodLimits` found it: `new`,
   * `free` (a retry of one already counted, not counted again) or `counted`
   * (a retry past the free ones). Never the id itself.
   */
  retry?: string;
  /** A failed reply's counts: `true` once given back, `false` if giving them back failed. */
  refunded?: boolean;
}

export type Logger = (entry: LogEntry) => void;

export const consoleLogger: Logger = (entry) => {
  console.log(JSON.stringify(entry));
};
