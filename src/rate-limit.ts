import type { Config } from "./config.js";
import type { SessionKind } from "./coach/request.js";
import type { ProxyStore } from "./store/store.js";

/**
 * How many replies a request may use, counted in Redis.
 *
 * **Subscribers** (a verified subscription, `src/subscription/`) get the
 * stated limits, per subscription rather than per device, so a reinstall
 * doesn't reset them and one allowance covers a person's devices (steady
 * `docs/technical_decisions.md`, "The coach is paid", item 7):
 * - `chat`: `COACH_CHAT_DAILY_LIMIT` (15) a UTC day.
 * - `weekly` and `summary`: `COACH_WEEKLY_SESSION_LIMIT` (40) a UTC week,
 *   Monday to Monday, apart from chat, so a busy chat day never costs
 *   someone their weekly check-in.
 * - The global daily count still goes up, but past
 *   `COACH_GLOBAL_DAILY_LIMIT` it only raises an alert in the log: a person
 *   who paid is never refused because others used the coach.
 *
 * **Everyone else** (shadow mode, the dev bypass): `COACH_DAILY_LIMIT` per
 * attested device and `COACH_GLOBAL_DAILY_LIMIT` across all, both refusing,
 * as before subscriptions.
 *
 * Every count is given back if the reply then fails (`refundCounts`).
 */

/**
 * Which limit was hit. Sent to the app with `rate_limited`. `photo` and
 * `described` are the food estimate's (`checkFoodLimits`).
 */
export type LimitScope = "chat" | "weekly" | "device" | "global" | "photo" | "described";

export type LimitResult =
  | {
      ok: true;
      /** The counters this request went up, to give back if the reply fails. */
      counted: string[];
      /** The global daily count is past its limit (subscribers only; logged, not refused). */
      globalAlert: boolean;
    }
  | { ok: false; scope: LimitScope; retryAfter: number };

const DAY_MS = 24 * 60 * 60 * 1000;

/** The UTC day of `now`, `yyyy-mm-dd`, and the next UTC midnight in seconds. */
export function utcDay(now: Date): { day: string; resetAt: number } {
  const day = now.toISOString().slice(0, 10);
  const resetAt = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1) / 1000;
  return { day, resetAt };
}

/** The UTC week of `now`, named by its Monday (`yyyy-mm-dd`), and the next Monday's midnight in seconds. */
export function utcWeek(now: Date): { week: string; resetAt: number } {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const sinceMonday = (now.getUTCDay() + 6) % 7; // Monday 0 … Sunday 6
  const monday = midnight - sinceMonday * DAY_MS;
  return { week: new Date(monday).toISOString().slice(0, 10), resetAt: (monday + 7 * DAY_MS) / 1000 };
}

const secondsUntil = (resetAt: number, now: Date) => Math.max(1, Math.ceil(resetAt - now.getTime() / 1000));

export interface LimitRequest {
  /** The attested key's hash, or `dev-bypass`. */
  subject: string;
  kind: SessionKind;
  /** The verified subscription's id, or `null`. */
  subscriptionId: string | null;
}

/** One request's own allowance: a counter, its limit, when it resets, and the scope reported. */
interface Allowance {
  key: string;
  limit: number;
  /** Unix seconds. */
  resetAt: number;
  scope: LimitScope;
}

/**
 * Counts one request against its own allowance, then the global daily count.
 * The own allowance first, so a request over it doesn't use up the global
 * one. Past the global limit, `refuseGlobal` refuses (and gives both counts
 * back); otherwise it's only an alert.
 */
async function take(
  store: ProxyStore,
  own: Allowance,
  config: Config,
  now: Date,
  refuseGlobal: boolean,
): Promise<LimitResult> {
  const { day, resetAt: dayReset } = utcDay(now);
  const globalKey = `global:${day}`;
  const used = await store.incrementDaily(own.key, own.resetAt);
  if (used > own.limit) {
    // Over the limit: this one isn't served, so it doesn't stay counted.
    await store.decrementDaily(own.key);
    return { ok: false, scope: own.scope, retryAfter: secondsUntil(own.resetAt, now) };
  }
  const global = await store.incrementDaily(globalKey, dayReset);
  if (global > config.globalDailyLimit && refuseGlobal) {
    await Promise.all([store.decrementDaily(own.key), store.decrementDaily(globalKey)]);
    return { ok: false, scope: "global", retryAfter: secondsUntil(dayReset, now) };
  }
  return { ok: true, counted: [own.key, globalKey], globalAlert: global > config.globalDailyLimit };
}

export async function checkLimits(store: ProxyStore, request: LimitRequest, config: Config, now: Date): Promise<LimitResult> {
  const { day, resetAt: dayReset } = utcDay(now);

  if (request.subscriptionId !== null) {
    const id = request.subscriptionId;
    const own: Allowance =
      request.kind === "chat"
        ? { key: `sub-chat:${day}:${id}`, limit: config.chatDailyLimit, resetAt: dayReset, scope: "chat" }
        : (() => {
            const { week, resetAt } = utcWeek(now);
            return { key: `sub-weekly:${week}:${id}`, limit: config.weeklySessionLimit, resetAt, scope: "weekly" as const };
          })();
    return take(store, own, config, now, false);
  }

  const device: Allowance = { key: `device:${day}:${request.subject}`, limit: config.dailyLimit, resetAt: dayReset, scope: "device" };
  return take(store, device, config, now, true);
}

/** A food estimate: from a photo (with or without text), or described in words only. */
export type FoodKind = "photo" | "described";

export interface FoodLimitRequest {
  /** The attested key's hash, or `dev-bypass`. */
  subject: string;
  kind: FoodKind;
  /** The verified subscription's id, or `null` (the dev bypass only: food always needs a subscription otherwise). */
  subscriptionId: string | null;
}

/**
 * The food estimate's limits (steady-backend#12): per subscription per UTC
 * day, `FOOD_PHOTO_DAILY_LIMIT` (5) photo estimates and
 * `FOOD_DESCRIBED_DAILY_LIMIT` (15) described ones, counted apart from each
 * other and from the coach's. Scope `photo` or `described`.
 *
 * Every estimate also counts towards the coach's global daily count, the
 * one backstop on what the proxy spends at Anthropic. As for the coach, past
 * it a subscriber only raises an alert; the dev bypass (no subscription) is
 * refused (`global`), and its own allowance is counted per attested subject.
 */
export async function checkFoodLimits(
  store: ProxyStore,
  request: FoodLimitRequest,
  config: Config,
  now: Date,
): Promise<LimitResult> {
  const { day, resetAt } = utcDay(now);
  const owner = request.subscriptionId ?? `key:${request.subject}`;
  const limit = request.kind === "photo" ? config.foodPhotoDailyLimit : config.foodDescribedDailyLimit;
  const own: Allowance = { key: `food-${request.kind}:${day}:${owner}`, limit, resetAt, scope: request.kind };
  return take(store, own, config, now, request.subscriptionId === null);
}

/** Gives back a failed reply's counts. */
export async function refundCounts(store: ProxyStore, counted: readonly string[]): Promise<void> {
  await Promise.all(counted.map((key) => store.decrementDaily(key)));
}
