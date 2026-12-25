import { shortHash } from "./attest/bytes.js";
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
 * **TestFlight and App Review installs** (no subscription needed): the
 * subscriber's limits, per attested key, and one more that refuses across
 * them all, `TESTFLIGHT_GLOBAL_DAILY_LIMIT` a UTC day (scope `global`).
 *
 * Every count is given back if the reply then fails (`refundCounts`).
 */

/**
 * Which limit was hit. Sent to the app with `rate_limited`. `photo` and
 * `described` are the food estimate's (`checkFoodLimits`), `member` a group
 * member's (`checkMemberLimit`), and `address` where wrong invite codes come from
 * (`checkJoinLimits`).
 */
export type LimitScope = "chat" | "weekly" | "device" | "global" | "photo" | "described" | "member" | "address";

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
  /** The verified subscription's id (or the TestFlight grant's), or `null`. */
  subscriptionId: string | null;
  /** `subscriptionId` is a TestFlight grant's. */
  testFlight?: boolean;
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
  testFlight = false,
): Promise<LimitResult> {
  const { day, resetAt: dayReset } = utcDay(now);
  const globalKey = `global:${day}`;
  const used = await store.incrementDaily(own.key, own.resetAt);
  if (used > own.limit) {
    // Over the limit: this one isn't served, so it doesn't stay counted.
    await store.decrementDaily(own.key);
    return { ok: false, scope: own.scope, retryAfter: secondsUntil(own.resetAt, now) };
  }
  const shared = [own.key];
  if (testFlight) {
    const testFlightKey = `testflight:${day}`;
    shared.push(testFlightKey);
    if ((await store.incrementDaily(testFlightKey, dayReset)) > config.testFlightGlobalDailyLimit) {
      await Promise.all(shared.map((key) => store.decrementDaily(key)));
      return { ok: false, scope: "global", retryAfter: secondsUntil(dayReset, now) };
    }
  }
  const global = await store.incrementDaily(globalKey, dayReset);
  const counted = [...shared, globalKey];
  if (global > config.globalDailyLimit && refuseGlobal) {
    await Promise.all(counted.map((key) => store.decrementDaily(key)));
    return { ok: false, scope: "global", retryAfter: secondsUntil(dayReset, now) };
  }
  return { ok: true, counted, globalAlert: global > config.globalDailyLimit };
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
    return take(store, own, config, now, false, request.testFlight);
  }

  const device: Allowance = { key: `device:${day}:${request.subject}`, limit: config.dailyLimit, resetAt: dayReset, scope: "device" };
  return take(store, device, config, now, true);
}

/** A food estimate: from a photo (with or without text), or described in words only. */
export type FoodKind = "photo" | "described";

/**
 * How many times one `requestId` may be served again without counting, after
 * the time it counted: a reply the phone never got (a dropped connection, its
 * 60 s timeout firing near the proxy's 50 s deadline, a relaunch).
 */
export const FOOD_FREE_RETRIES_PER_REQUEST_ID = 2;

/**
 * The most retries served without counting, per subscription per kind per UTC
 * day, whatever ids they carry. The bound on reuse: an app that reuses ids
 * for different meals gets at most this many estimates a day past each limit
 * (5 + 2 photos, 15 + 2 described). Past it a retry counts as a new estimate.
 */
export const FOOD_FREE_RETRIES_DAILY = 2;

/**
 * How long a `requestId` is remembered after the UTC day it was first taken
 * ends, so a retry just after midnight still isn't counted again. Its
 * counter's expiry is set once, when it's created: reuse never extends it.
 */
export const FOOD_REQUEST_ID_GRACE_SECONDS = 60 * 60;

export interface FoodLimitRequest {
  /** The attested key's hash, or `dev-bypass`. */
  subject: string;
  kind: FoodKind;
  /**
   * The verified subscription's id (or the TestFlight grant's), or `null`
   * (the dev bypass only: food always needs one of the two otherwise).
   */
  subscriptionId: string | null;
  /** `subscriptionId` is a TestFlight grant's. */
  testFlight?: boolean;
  /** The app's id for this estimate (a UUID, lower case), the same on every retry of it. */
  requestId: string;
}

/**
 * What `checkFoodLimits` did with the request's `requestId`: `new` (its first
 * time, counted), `free` (a retry of one already counted: not counted again),
 * or `counted` (a retry past `FOOD_FREE_RETRIES_PER_REQUEST_ID` or
 * `FOOD_FREE_RETRIES_DAILY`, counted like a new estimate). Logged as `retry`.
 */
export type FoodRetry = "new" | "free" | "counted";

export type FoodLimitResult = (LimitResult & { ok: false }) | (LimitResult & { ok: true; retry: FoodRetry });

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
 *
 * **A retry isn't counted twice.** Each `requestId` has a counter of the
 * attempts taken with it (`food-id:<kind>:<owner>:<id>`), given back like
 * every other count when the attempt fails. The first attempt counts as
 * usual. While an earlier attempt with the same id stands (served, or still
 * running), the next `FOOD_FREE_RETRIES_PER_REQUEST_ID` are served without
 * counting against the day's limit, even when that limit is now used up:
 * the meal was already paid for. They draw instead on
 * `FOOD_FREE_RETRIES_DAILY` (`food-retry-<kind>:<day>:<owner>`); past
 * either, a retry counts as a new estimate. Free retries still count towards
 * the global daily count, since each is a real call to Anthropic.
 *
 * Nothing from the meal is kept: the id is random, made by the app.
 */
export async function checkFoodLimits(
  store: ProxyStore,
  request: FoodLimitRequest,
  config: Config,
  now: Date,
): Promise<FoodLimitResult> {
  const { day, resetAt } = utcDay(now);
  const owner = request.subscriptionId ?? `key:${request.subject}`;
  const refuseGlobal = request.subscriptionId === null;
  const idKey = `food-id:${request.kind}:${owner}:${request.requestId}`;

  const attempt = await store.incrementKeepingExpiry(idKey, resetAt + FOOD_REQUEST_ID_GRACE_SECONDS);
  const isRetry = attempt > 1;

  if (isRetry && attempt <= 1 + FOOD_FREE_RETRIES_PER_REQUEST_ID) {
    const free: Allowance = { key: `food-retry-${request.kind}:${day}:${owner}`, limit: FOOD_FREE_RETRIES_DAILY, resetAt, scope: request.kind };
    const taken = await take(store, free, config, now, refuseGlobal, request.testFlight);
    if (taken.ok) return { ...taken, counted: [...taken.counted, idKey], retry: "free" };
    if (taken.scope === "global") {
      await store.decrementDaily(idKey);
      return taken;
    }
    // Today's free retries are used up: it counts as a new estimate.
  }

  const limit = request.kind === "photo" ? config.foodPhotoDailyLimit : config.foodDescribedDailyLimit;
  const own: Allowance = { key: `food-${request.kind}:${day}:${owner}`, limit, resetAt, scope: request.kind };
  const taken = await take(store, own, config, now, refuseGlobal, request.testFlight);
  if (!taken.ok) {
    // Refused: the attempt doesn't stand, so the id isn't marked as counted.
    await store.decrementDaily(idKey);
    return taken;
  }
  return { ...taken, counted: [...taken.counted, idKey], retry: isRetry ? "counted" : "new" };
}

/**
 * New group members: `GROUPS_CREATE_DAILY_LIMIT` per attested device (scope
 * `device`), then `GROUPS_CREATE_GLOBAL_DAILY_LIMIT` across all of them
 * (`global`), per UTC day. Apart from the coach's counts. The counter names
 * the key's hash and never the member it made.
 */
export async function checkMemberCreateLimits(
  store: ProxyStore,
  subject: string,
  config: Config,
  now: Date,
): Promise<LimitResult> {
  const { day, resetAt } = utcDay(now);
  const deviceKey = `groups-create:${day}:${subject}`;
  const globalKey = `groups-create-global:${day}`;
  const retryAfter = secondsUntil(resetAt, now);
  if ((await store.incrementDaily(deviceKey, resetAt)) > config.groupsCreateDailyLimit) {
    await store.decrementDaily(deviceKey);
    return { ok: false, scope: "device", retryAfter };
  }
  const counted = [deviceKey, globalKey];
  if ((await store.incrementDaily(globalKey, resetAt)) > config.groupsCreateGlobalDailyLimit) {
    await refundCounts(store, counted);
    return { ok: false, scope: "global", retryAfter };
  }
  return { ok: true, counted, globalAlert: false };
}

/** One request by a group member: `GROUPS_MEMBER_DAILY_LIMIT` per UTC day, scope `member`. */
export async function checkMemberLimit(store: ProxyStore, memberId: string, config: Config, now: Date): Promise<LimitResult> {
  const { day, resetAt } = utcDay(now);
  const key = `groups-member:${day}:${shortHash(memberId)}`;
  if ((await store.incrementDaily(key, resetAt)) > config.groupsMemberDailyLimit) {
    await store.decrementDaily(key);
    return { ok: false, scope: "member", retryAfter: secondsUntil(resetAt, now) };
  }
  return { ok: true, counted: [key], globalAlert: false };
}

/**
 * One try at an invite code: `GROUPS_JOIN_MEMBER_DAILY_LIMIT` per member
 * (scope `member`), then `GROUPS_JOIN_ADDRESS_DAILY_LIMIT` per address
 * (`address`), per UTC day. The handler gives a try back when the code
 * worked, so only wrong ones add up. `addressHash` is scrambled and changes
 * daily (`hashAddress`); the address itself is never stored.
 */
export async function checkJoinLimits(
  store: ProxyStore,
  memberId: string,
  addressHash: string,
  config: Config,
  now: Date,
): Promise<LimitResult> {
  const { day, resetAt } = utcDay(now);
  const memberKey = `groups-join:${day}:${shortHash(memberId)}`;
  const addressKey = `groups-join-address:${day}:${addressHash}`;
  const retryAfter = secondsUntil(resetAt, now);
  if ((await store.incrementDaily(memberKey, resetAt)) > config.groupsJoinMemberDailyLimit) {
    await store.decrementDaily(memberKey);
    return { ok: false, scope: "member", retryAfter };
  }
  const counted = [memberKey, addressKey];
  if ((await store.incrementDaily(addressKey, resetAt)) > config.groupsJoinAddressDailyLimit) {
    await refundCounts(store, counted);
    return { ok: false, scope: "address", retryAfter };
  }
  return { ok: true, counted, globalAlert: false };
}

/** Gives back a failed reply's counts. */
export async function refundCounts(store: ProxyStore, counted: readonly string[]): Promise<void> {
  await Promise.all(counted.map((key) => store.decrementDaily(key)));
}
