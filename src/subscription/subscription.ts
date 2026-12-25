import type { AuthResult } from "../auth.js";
import { shortHash } from "../attest/bytes.js";
import type { SubscriptionDeps } from "../deps.js";
import type { LogEntry } from "../log.js";

/**
 * The coach is paid (steady docs/technical_decisions.md, "The coach is paid",
 * item 8): every coach request carries proof of a subscription, and the proxy
 * checks it before calling the model. Still no accounts: like App Attest, it
 * proves something about the purchase, not who the person is.
 *
 * `checkSubscription` is the one platform-neutral entry point. The App Store
 * is the only store today (`app-store.ts`); a Google Play purchase token
 * would be a second `SubscriptionVerifier`, picked by `proof.store`.
 */

/** What the app sends in the request body's `subscription` field. */
export interface SubscriptionProof {
  store: "app_store";
  /** StoreKit 2's `jwsRepresentation` of the coach's current transaction. */
  signedTransaction: string;
}

/**
 * The longest `subscription.signedTransaction`. A StoreKit 2 JWS is a few KB,
 * most of it the three-certificate `x5c` chain.
 */
export const SIGNED_TRANSACTION_MAX_CHARS = 16_384;

/** Why a proof didn't count. Logged; the app only sees `not_subscribed`. */
export type SubscriptionFailure =
  /** Not a JWS, or a payload missing what's needed. */
  | "malformed"
  /** The chain or signature didn't verify against Apple's root. */
  | "signature"
  /** Xcode's unsigned local environments, or sandbox where it isn't accepted. */
  | "environment"
  /** Another app's purchase. */
  | "app"
  /** Not one of the coach's auto-renewable products. */
  | "product"
  /** Refunded or otherwise revoked. */
  | "revoked"
  /** Past its `expiresDate`. */
  | "expired";

/** A proof that verified. */
export interface VerifiedSubscription {
  /** Stable per subscription across renewals and devices: the store, its environment and `storeSubscriptionId`. */
  id: string;
  /** The store's own id for the subscription (the App Store's original transaction id). */
  storeSubscriptionId: string;
  /** This proof's own transaction id: a renewal or a new purchase has a new one. */
  transactionId: string;
  /** When this proof stops counting, epoch ms. */
  entitledUntil: number;
  environment: "production" | "sandbox";
}

export type SubscriptionCheck = ({ ok: true } & VerifiedSubscription) | { ok: false; reason: SubscriptionFailure };

export interface SubscriptionVerifier {
  verify(proof: SubscriptionProof, now: Date): Promise<SubscriptionCheck>;
  /** Whether a signed `AppTransaction` is from a TestFlight or App Review install of this app. */
  isSandboxInstall(signedAppTransaction: string): Promise<boolean>;
}

/** The store's current answer for a subscription, or `unknown` when it couldn't be asked. */
export type StatusAnswer = "entitled" | "not_entitled" | "unknown";

/** Asks the store for a subscription's current status (`app-store-status.ts`). */
export interface SubscriptionStatusSource {
  status(subscription: VerifiedSubscription): Promise<StatusAnswer>;
}

/**
 * How long the store's answer is kept: the daily recheck. A refund shows up
 * within this long of going through.
 */
export const STATUS_RECHECK_SECONDS = 24 * 60 * 60;

/** How long an `unknown` (the store didn't answer) is kept, so an outage isn't asked again on every request. */
export const STATUS_UNKNOWN_SECONDS = 60 * 60;

/**
 * How long one request's claim on a recheck stands: past the status
 * request's 3 s timeout, so the claim outlives the call it guards.
 */
export const STATUS_CLAIM_SECONDS = 10;

/**
 * How many App Attest keys may share one subscription. Reinstalls and new
 * phones make new keys, and App Store 3.1.2(a) wants a subscription to work
 * on all of a person's devices, so it's generous; it stops one purchase being
 * passed around.
 */
export const MAX_KEYS_PER_SUBSCRIPTION = 5;

/** A key that hasn't used a subscription for this long stops counting towards the cap. */
export const SUBSCRIPTION_KEY_IDLE_MS = 30 * 24 * 60 * 60 * 1000;

export type SubscriptionGate =
  | {
      allow: true;
      /**
       * The verified subscription; a TestFlight grant (`testflight:<key>`,
       * `testFlight: true`); or `null` (dev bypass, or not required and not
       * verified).
       */
      subscriber: { id: string; testFlight?: boolean } | null;
    }
  | { allow: false; code: "not_subscribed" | "device_limit" };

/**
 * Decides whether a reply request may go ahead on subscription grounds, and
 * records what it found in `fields` for the log.
 *
 * - The dev bypass (Simulator, never production) skips the check: the
 *   Simulator can't produce a transaction Apple signed.
 * - Otherwise the proof is verified, the store's current status is checked
 *   about daily (`recheckStatus`: catches a refund the signed transaction
 *   can't show), and the attested key is bound to the subscription, at most
 *   `MAX_KEYS_PER_SUBSCRIPTION` keys each.
 * - When `COACH_REQUIRE_SUBSCRIPTION` is off, nothing here refuses a request:
 *   it only verifies and logs (shadow mode), so the check can be watched on
 *   real traffic before it's switched on.
 * - `options.required` overrides that setting. The food estimate passes
 *   `true`: it's new, so there are no builds that don't send a subscription.
 * - With no subscription that counts, a TestFlight or App Review install
 *   (`options.appTransaction`, `TESTFLIGHT_FREE_ACCESS`) goes ahead anyway,
 *   with its own per-key limits (steady-backend#23). A TestFlight build sees
 *   only sandbox purchases, never the person's real one. No device slot is
 *   bound for it.
 */
export async function checkSubscription(
  proof: SubscriptionProof | undefined,
  auth: Extract<AuthResult, { ok: true }>,
  deps: SubscriptionDeps,
  fields: Partial<LogEntry>,
  options: { required?: boolean; appTransaction?: string | undefined } = {},
): Promise<SubscriptionGate> {
  const required = options.required ?? deps.config.requireSubscription;
  if (auth.via === "bypass") {
    fields.subscription = "bypass";
    return { allow: true, subscriber: null };
  }
  /** No subscription that counts: a TestFlight grant, or what `required` says. */
  const without = async (code: "not_subscribed" | "device_limit"): Promise<SubscriptionGate> => {
    if (
      options.appTransaction !== undefined &&
      deps.config.testFlightFreeAccess &&
      (await deps.subscriptions().isSandboxInstall(options.appTransaction))
    ) {
      fields.subscription = "testflight";
      return { allow: true, subscriber: { id: `testflight:${auth.subject}`, testFlight: true } };
    }
    return required ? { allow: false, code } : { allow: true, subscriber: null };
  };

  if (proof === undefined) {
    fields.subscription = "none";
    return without("not_subscribed");
  }

  const check = await deps.subscriptions().verify(proof, deps.now());
  if (!check.ok) {
    fields.subscription = check.reason;
    return without("not_subscribed");
  }
  fields.sub = shortHash(check.id);
  fields.subEnv = check.environment;

  if ((await recheckStatus(check, deps, fields)) === "not_entitled") {
    fields.subscription = "store_not_entitled";
    return without("not_subscribed");
  }

  const bound = await deps
    .store()
    .bindSubscriptionKey(
      check.id,
      auth.subject,
      deps.now().getTime(),
      MAX_KEYS_PER_SUBSCRIPTION,
      SUBSCRIPTION_KEY_IDLE_MS,
    );
  if (bound === "full") {
    fields.subscription = "device_limit";
    return without("device_limit");
  }
  fields.subscription = "verified";
  return { allow: true, subscriber: { id: check.id } };
}

/**
 * The store's current status for this proof, at most once a day per
 * transaction (cached in Redis). Keyed by the proof's transaction, so a new
 * purchase after a refund is asked about afresh rather than refused for a
 * day. When the store can't be asked (no In-App Purchase key in this
 * deployment, an outage, a timeout), the answer is `unknown` and the signed
 * transaction alone decides. The same goes for a Redis error (the cache is
 * an optimisation, never a reason to fail a valid proof) and for a request
 * that finds another already asking the store (single-flight: one call to
 * Apple per transaction, however many requests arrive when the cache
 * expires).
 */
async function recheckStatus(
  subscription: VerifiedSubscription,
  deps: SubscriptionDeps,
  fields: Partial<LogEntry>,
): Promise<StatusAnswer> {
  const source = deps.subscriptionStatus();
  if (source === null) {
    fields.recheck = "not_configured";
    return "unknown";
  }
  const store = deps.store();
  const key = `${subscription.id}:${subscription.transactionId}`;
  try {
    const cached = await store.getSubscriptionStatus(key);
    if (cached !== null) return cached;
    if (!(await store.claimSubscriptionStatusCheck(key, STATUS_CLAIM_SECONDS))) {
      fields.recheck = "in_flight";
      return "unknown";
    }
  } catch {
    fields.recheck = "cache_error";
    return "unknown";
  }

  const answer = await source.status(subscription);
  fields.recheck = answer;
  try {
    await store.putSubscriptionStatus(key, answer, answer === "unknown" ? STATUS_UNKNOWN_SECONDS : STATUS_RECHECK_SECONDS);
  } catch {
    // Not cached: the next request asks again once the claim lapses.
  }
  return answer;
}
