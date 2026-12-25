import { randomBytes } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { APPLE_APP_ATTEST_ROOT_PEM } from "./attest/apple-root.js";
import { ConfigError, readConfig, SUBSCRIPTION_PRODUCTS, type Config } from "./config.js";
import { ApnsPusher, type Pusher } from "./groups/apns.js";
import { createGroupsDb, type GroupsDb } from "./groups/db.js";
import { ReportEmailer } from "./groups/report-email.js";
import type { ReportNotifier } from "./groups/reports.js";
import { consoleLogger, type Logger } from "./log.js";
import type { ProxyStore } from "./store/store.js";
import { UpstashStore } from "./store/upstash.js";
import { APPLE_ROOT_CA_G3_PEM } from "./subscription/apple-root.js";
import { AppStoreVerifier } from "./subscription/app-store.js";
import { AppStoreStatusSource } from "./subscription/app-store-status.js";
import type { SubscriptionStatusSource, SubscriptionVerifier } from "./subscription/subscription.js";
import type { FoodModelClient } from "./food/estimate.js";
import { UPSTREAM_CLIENT_OPTIONS, upstreamFrom, type CoachUpstream } from "./upstream.js";

/**
 * Everything a handler needs from the outside world. Production builds it
 * from the environment (`productionDeps`); tests pass fakes. The store and
 * the upstream are functions so a missing secret fails only the requests
 * that need it (the kill switch answers with nothing configured).
 */
export interface Deps {
  config: Config;
  store(): ProxyStore;
  upstream(): CoachUpstream;
  /** The food estimate's (non-streamed) call. Production: the same Anthropic client as `upstream`. */
  food(): FoodModelClient;
  /** Verifies subscription proofs. Production: against Apple Root CA - G3. */
  subscriptions(): SubscriptionVerifier;
  /** The store's status API for the daily recheck, or `null` without an In-App Purchase key. */
  subscriptionStatus(): SubscriptionStatusSource | null;
  /** The groups database. Only the groups endpoints may call it. */
  groupsDb(): GroupsDb;
  /** Emails Jordan about a report. Unset without a Resend key and an address. */
  reportNotifier?: ReportNotifier;
  /** Sends wave notifications. Unset or `null` without an Apple push key. */
  pusher?(): Pusher | null;
  /** Trusted App Attest roots, PEM. Production: Apple's root only. */
  appleRoots: readonly string[];
  now(): Date;
  randomBytes(size: number): Uint8Array;
  log: Logger;
}

/**
 * What each part may use, so reaching for anything else doesn't compile. The
 * one that matters most: nothing outside Groups has `groupsDb`, and Groups
 * has neither the model nor subscriptions (CLAUDE.md, "Boundaries").
 */
export type AuthDeps = Pick<Deps, "config" | "store">;
export type SubscriptionDeps = Pick<Deps, "config" | "store" | "subscriptions" | "subscriptionStatus" | "now">;
export type AttestDeps = Pick<Deps, "config" | "store" | "appleRoots" | "now" | "randomBytes" | "log">;
export type CoachDeps = AuthDeps & SubscriptionDeps & Pick<Deps, "upstream" | "log">;
export type FoodDeps = AuthDeps & SubscriptionDeps & Pick<Deps, "food" | "log">;
export type GroupsDeps = AuthDeps & Pick<Deps, "groupsDb" | "reportNotifier" | "pusher" | "now" | "randomBytes" | "log">;

let cached: Deps | undefined;

export function productionDeps(): Deps {
  if (cached !== undefined) return cached;
  const config = readConfig(process.env);
  let store: ProxyStore | undefined;
  let client: Anthropic | undefined;
  let upstream: CoachUpstream | undefined;
  const anthropic = (): Anthropic => {
    if (client !== undefined) return client;
    if (config.anthropicApiKey === undefined) throw new ConfigError("ANTHROPIC_API_KEY is not set");
    client = new Anthropic({ apiKey: config.anthropicApiKey, ...UPSTREAM_CLIENT_OPTIONS });
    return client;
  };
  let groupsDb: GroupsDb | undefined;
  let pusher: Pusher | undefined;
  let subscriptions: SubscriptionVerifier | undefined;
  const statusKey = config.inAppPurchaseKey;
  const status = statusKey === undefined ? null : new AppStoreStatusSource(statusKey, config.bundleId);
  cached = {
    config,
    store() {
      if (store !== undefined) return store;
      if (config.redisUrl === undefined || config.redisToken === undefined) {
        throw new ConfigError("Upstash Redis REST URL and token are not set");
      }
      store = new UpstashStore(config.redisUrl, config.redisToken);
      return store;
    },
    upstream() {
      upstream ??= upstreamFrom(anthropic());
      return upstream;
    },
    food: anthropic,
    subscriptions() {
      subscriptions ??= appStoreVerifier(config, [APPLE_ROOT_CA_G3_PEM]);
      return subscriptions;
    },
    subscriptionStatus: () => status,
    groupsDb() {
      if (groupsDb !== undefined) return groupsDb;
      if (config.groupsDatabaseUrl === undefined) throw new ConfigError("GROUPS_DATABASE_URL is not set");
      groupsDb = createGroupsDb(config.groupsDatabaseUrl);
      return groupsDb;
    },
    ...(config.reportEmail === undefined ? {} : { reportNotifier: new ReportEmailer(config.reportEmail.apiKey, config.reportEmail.to) }),
    pusher() {
      if (config.apnsKey === undefined) return null;
      pusher ??= new ApnsPusher(config.apnsKey, config.bundleId);
      return pusher;
    },
    appleRoots: [APPLE_APP_ATTEST_ROOT_PEM],
    now: () => new Date(),
    randomBytes: (size) => new Uint8Array(randomBytes(size)),
    log: consoleLogger,
  };
  return cached;
}

/** The App Store verifier for `config`, trusting `roots` (PEM). Tests pass their own CA. */
export const appStoreVerifier = (config: Config, roots: readonly string[]): SubscriptionVerifier =>
  new AppStoreVerifier({
    roots,
    bundleId: config.bundleId,
    appAppleId: config.appAppleId,
    products: SUBSCRIPTION_PRODUCTS,
    acceptSandbox: config.acceptSandbox,
  });
