/**
 * Settings, read from environment variables (README.md, "Environment
 * variables"). Parsing never throws for a missing secret: the kill switch has
 * to work even when nothing else is configured. The clients that need a
 * secret check for it when they're created (`deps.ts`).
 */

export type AttestEnv = "production" | "development";

export interface Config {
  /** `COACH_ENABLED === "true"`. Anything else switches the coach off. */
  coachEnabled: boolean;
  anthropicApiKey: string | undefined;
  redisUrl: string | undefined;
  redisToken: string | undefined;
  /** Team id and bundle id, `UXZV3C926U.com.jmagic.steady`. */
  appId: string;
  /** Which App Attest environment's keys are accepted. */
  attestEnv: AttestEnv;
  /** Requests per attested device per UTC day. */
  dailyLimit: number;
  /**
   * Requests across all devices per UTC day. Refuses requests without a
   * verified subscription; for subscribers it's only an alert in the log.
   */
  globalDailyLimit: number;
  /** Chat replies per subscription per UTC day (`COACH_CHAT_DAILY_LIMIT`). */
  chatDailyLimit: number;
  /** Weekly-session and summary replies per subscription per UTC week (`COACH_WEEKLY_SESSION_LIMIT`). */
  weeklySessionLimit: number;
  /** Photo food estimates per subscription per UTC day (`FOOD_PHOTO_DAILY_LIMIT`). */
  foodPhotoDailyLimit: number;
  /** Described (typed or spoken) food estimates per subscription per UTC day (`FOOD_DESCRIBED_DAILY_LIMIT`). */
  foodDescribedDailyLimit: number;
  /** `COACH_DEV_BYPASS_TOKEN`, if set. Honoured only outside production. */
  devBypassToken: string | undefined;
  /** Vercel's own `VERCEL_ENV`: `production`, `preview` or `development`. */
  vercelEnv: string | undefined;
  /**
   * `COACH_REQUIRE_SUBSCRIPTION === "true"`: refuse coach requests without a
   * verified subscription. Off, the check only verifies and logs (shadow
   * mode), for builds that don't send one yet.
   */
  requireSubscription: boolean;
  /** The bundle id: `appId` after the team id. */
  bundleId: string;
  /** The app's App Store id (`APP_APPLE_ID`), which Apple's production verifier needs. */
  appAppleId: number;
  /** Whether sandbox purchases count (`APP_STORE_ACCEPT_SANDBOX`, default true: App Review buys in sandbox). */
  acceptSandbox: boolean;
  /** `TESTFLIGHT_FREE_ACCESS`: TestFlight and App Review installs need no subscription. On unless `false`. */
  testFlightFreeAccess: boolean;
  testFlightGlobalDailyLimit: number;
  /**
   * The In-App Purchase key, for the daily status recheck: set only when all
   * three of `APPLE_IAP_PRIVATE_KEY`, `APPLE_IAP_KEY_ID` and
   * `APPLE_IAP_ISSUER_ID` are. Without it the recheck is skipped.
   */
  inAppPurchaseKey: { privateKey: string; keyId: string; issuerId: string } | undefined;
  /**
   * `GROUPS_ENABLED === "true"`. Groups' own switch: `coachEnabled` doesn't
   * touch it, nor it the coach. Deleting a member works even when it's off.
   */
  groupsEnabled: boolean;
  /** The groups Postgres (`GROUPS_DATABASE_URL`). Only the groups endpoints use it. */
  groupsDatabaseUrl: string | undefined;
  /** New members per attested device per UTC day (`GROUPS_CREATE_DAILY_LIMIT`). */
  groupsCreateDailyLimit: number;
  /** New members across all devices per UTC day (`GROUPS_CREATE_GLOBAL_DAILY_LIMIT`). */
  groupsCreateGlobalDailyLimit: number;
  /** Requests per member per UTC day (`GROUPS_MEMBER_DAILY_LIMIT`). */
  groupsMemberDailyLimit: number;
  /** Wrong invite codes per member per UTC day (`GROUPS_JOIN_MEMBER_DAILY_LIMIT`). */
  groupsJoinMemberDailyLimit: number;
  /** Wrong invite codes per IP address per UTC day (`GROUPS_JOIN_ADDRESS_DAILY_LIMIT`). */
  groupsJoinAddressDailyLimit: number;
  /** Keys the stored hash of invite codes (`GROUPS_INVITE_KEY`). Changing it turns every invite off. */
  groupsInviteKey: string | undefined;
  /** `CRON_SECRET`, which Vercel sends with the daily clean-up's request. */
  cronSecret: string | undefined;
  /** The key for wave notifications: set only when both `APNS_KEY` and `APNS_KEY_ID` are. The team id is `appId`'s. */
  apnsKey: { key: string; keyId: string; teamId: string } | undefined;
  /** For emailing Jordan about a report: set only when both `RESEND_API_KEY` and `REPORTS_EMAIL_TO` are. */
  reportEmail: { apiKey: string; to: string } | undefined;
}

/** The coach's subscription products (steady: `SteadySubscriptionIds`). */
export const SUBSCRIPTION_PRODUCTS = ["steady_monthly", "steady_yearly"] as const;

export const DEFAULT_APP_ID = "UXZV3C926U.com.jmagic.steady";
export const DEFAULT_DAILY_LIMIT = 60;
export const DEFAULT_GLOBAL_DAILY_LIMIT = 1000;
/** The paywall's promise: "Up to 15 coach messages a day". */
export const DEFAULT_CHAT_DAILY_LIMIT = 15;
/** About 40 a week, so the weekly check-in (a dozen or so replies, plus the summary) always fits. */
export const DEFAULT_WEEKLY_SESSION_LIMIT = 40;
/** Photo estimates a day (Jordan, 2026-12-08): photos cost more and are slower to check. */
export const DEFAULT_FOOD_PHOTO_DAILY_LIMIT = 5;
/** Described estimates a day (typed or spoken; the server sees text either way). */
export const DEFAULT_FOOD_DESCRIBED_DAILY_LIMIT = 15;
/** Steady's App Store id (apps.apple.com/app/id6826394186). */
export const DEFAULT_APP_APPLE_ID = 6826394186;
/** Calls a day across all TestFlight and App Review installs: the backstop if a public TestFlight link leaks. */
export const DEFAULT_TESTFLIGHT_GLOBAL_DAILY_LIMIT = 200;

/** One is normal; a few more cover someone who deletes their data and joins again. */
export const DEFAULT_GROUPS_CREATE_DAILY_LIMIT = 5;
export const DEFAULT_GROUPS_CREATE_GLOBAL_DAILY_LIMIT = 500;
/** Far above real use (a few requests each time the app opens). */
export const DEFAULT_GROUPS_MEMBER_DAILY_LIMIT = 1000;
/** Room for typing a code wrong a few times. */
export const DEFAULT_GROUPS_JOIN_MEMBER_DAILY_LIMIT = 20;
/** Higher: a school or a phone network can put many people behind one address. */
export const DEFAULT_GROUPS_JOIN_ADDRESS_DAILY_LIMIT = 100;
/** `openssl rand -base64 32` gives 44. */
export const GROUPS_INVITE_KEY_MIN_LENGTH = 32;
/** The least Vercel advises. */
export const CRON_SECRET_MIN_LENGTH = 16;

/** A setting is present but unusable. The handlers answer `server_error`. */
export class ConfigError extends Error {
  override name = "ConfigError";
}

type Env = Record<string, string | undefined>;

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value.trim() === "" ? undefined : value.trim();

function positiveInt(env: Env, name: string, fallback: number): number {
  const raw = nonEmpty(env[name]);
  if (raw === undefined) return fallback;
  // Digits only, and small enough to be exact: a cap that rounds (or is
  // Infinity) could never trip.
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) {
    throw new ConfigError(`${name} must be a positive whole number`);
  }
  return Number(raw);
}

/**
 * The In-App Purchase key, or `undefined` unless all three parts are set. A
 * key pasted with literal `\n`s instead of line breaks is accepted too.
 */
function inAppPurchaseKey(env: Env): Config["inAppPurchaseKey"] {
  const privateKey = nonEmpty(env.APPLE_IAP_PRIVATE_KEY)?.replaceAll("\\n", "\n");
  const keyId = nonEmpty(env.APPLE_IAP_KEY_ID);
  const issuerId = nonEmpty(env.APPLE_IAP_ISSUER_ID);
  if (privateKey === undefined || keyId === undefined || issuerId === undefined) return undefined;
  return { privateKey, keyId, issuerId };
}

function reportEmail(env: Env): Config["reportEmail"] {
  const apiKey = nonEmpty(env.RESEND_API_KEY);
  const to = nonEmpty(env.REPORTS_EMAIL_TO);
  return apiKey === undefined || to === undefined ? undefined : { apiKey, to };
}

/** Whether `APNS_KEY` is usable is checked on the first notification, so a bad one breaks nothing else. */
function apnsKey(env: Env, appId: string): Config["apnsKey"] {
  const key = nonEmpty(env.APNS_KEY);
  const keyId = nonEmpty(env.APNS_KEY_ID);
  return key === undefined || keyId === undefined ? undefined : { key, keyId, teamId: appId.slice(0, appId.indexOf(".")) };
}

export function readConfig(env: Env): Config {
  const attestEnv = nonEmpty(env.APP_ATTEST_ENV) ?? "production";
  if (attestEnv !== "production" && attestEnv !== "development") {
    throw new ConfigError("APP_ATTEST_ENV must be production or development");
  }
  const appId = nonEmpty(env.APP_ATTEST_APP_ID) ?? DEFAULT_APP_ID;
  const bundleId = appId.slice(appId.indexOf(".") + 1);
  if (!appId.includes(".") || bundleId === "") throw new ConfigError("APP_ATTEST_APP_ID must be <team id>.<bundle id>");
  const acceptSandbox = nonEmpty(env.APP_STORE_ACCEPT_SANDBOX) ?? "true";
  if (acceptSandbox !== "true" && acceptSandbox !== "false") {
    throw new ConfigError("APP_STORE_ACCEPT_SANDBOX must be true or false");
  }
  const testFlightFreeAccess = nonEmpty(env.TESTFLIGHT_FREE_ACCESS) ?? "true";
  if (testFlightFreeAccess !== "true" && testFlightFreeAccess !== "false") {
    throw new ConfigError("TESTFLIGHT_FREE_ACCESS must be true or false");
  }
  return {
    coachEnabled: env.COACH_ENABLED === "true",
    anthropicApiKey: nonEmpty(env.ANTHROPIC_API_KEY),
    // Upstash's own names first, then the ones the Vercel Marketplace
    // integration sets.
    redisUrl: nonEmpty(env.UPSTASH_REDIS_REST_URL) ?? nonEmpty(env.KV_REST_API_URL),
    redisToken: nonEmpty(env.UPSTASH_REDIS_REST_TOKEN) ?? nonEmpty(env.KV_REST_API_TOKEN),
    appId,
    attestEnv,
    dailyLimit: positiveInt(env, "COACH_DAILY_LIMIT", DEFAULT_DAILY_LIMIT),
    globalDailyLimit: positiveInt(env, "COACH_GLOBAL_DAILY_LIMIT", DEFAULT_GLOBAL_DAILY_LIMIT),
    chatDailyLimit: positiveInt(env, "COACH_CHAT_DAILY_LIMIT", DEFAULT_CHAT_DAILY_LIMIT),
    weeklySessionLimit: positiveInt(env, "COACH_WEEKLY_SESSION_LIMIT", DEFAULT_WEEKLY_SESSION_LIMIT),
    foodPhotoDailyLimit: positiveInt(env, "FOOD_PHOTO_DAILY_LIMIT", DEFAULT_FOOD_PHOTO_DAILY_LIMIT),
    foodDescribedDailyLimit: positiveInt(env, "FOOD_DESCRIBED_DAILY_LIMIT", DEFAULT_FOOD_DESCRIBED_DAILY_LIMIT),
    devBypassToken: nonEmpty(env.COACH_DEV_BYPASS_TOKEN),
    vercelEnv: nonEmpty(env.VERCEL_ENV),
    requireSubscription: env.COACH_REQUIRE_SUBSCRIPTION === "true",
    bundleId,
    appAppleId: positiveInt(env, "APP_APPLE_ID", DEFAULT_APP_APPLE_ID),
    acceptSandbox: acceptSandbox === "true",
    testFlightFreeAccess: testFlightFreeAccess === "true",
    testFlightGlobalDailyLimit: positiveInt(env, "TESTFLIGHT_GLOBAL_DAILY_LIMIT", DEFAULT_TESTFLIGHT_GLOBAL_DAILY_LIMIT),
    inAppPurchaseKey: inAppPurchaseKey(env),
    groupsEnabled: env.GROUPS_ENABLED === "true",
    groupsDatabaseUrl: nonEmpty(env.GROUPS_DATABASE_URL),
    groupsCreateDailyLimit: positiveInt(env, "GROUPS_CREATE_DAILY_LIMIT", DEFAULT_GROUPS_CREATE_DAILY_LIMIT),
    groupsCreateGlobalDailyLimit: positiveInt(env, "GROUPS_CREATE_GLOBAL_DAILY_LIMIT", DEFAULT_GROUPS_CREATE_GLOBAL_DAILY_LIMIT),
    groupsMemberDailyLimit: positiveInt(env, "GROUPS_MEMBER_DAILY_LIMIT", DEFAULT_GROUPS_MEMBER_DAILY_LIMIT),
    groupsJoinMemberDailyLimit: positiveInt(env, "GROUPS_JOIN_MEMBER_DAILY_LIMIT", DEFAULT_GROUPS_JOIN_MEMBER_DAILY_LIMIT),
    groupsJoinAddressDailyLimit: positiveInt(env, "GROUPS_JOIN_ADDRESS_DAILY_LIMIT", DEFAULT_GROUPS_JOIN_ADDRESS_DAILY_LIMIT),
    groupsInviteKey: nonEmpty(env.GROUPS_INVITE_KEY),
    cronSecret: nonEmpty(env.CRON_SECRET),
    apnsKey: apnsKey(env, appId),
    reportEmail: reportEmail(env),
  };
}
