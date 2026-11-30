import type { AuthResult } from "../auth.js";
import { shortHash } from "../attest/bytes.js";
import type { Deps } from "../deps.js";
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

export type SubscriptionCheck =
  | {
      ok: true;
      /** Stable per subscription across renewals and devices: the store plus its original transaction id. */
      id: string;
      /** When this proof stops counting, epoch ms. */
      entitledUntil: number;
      environment: "production" | "sandbox";
    }
  | { ok: false; reason: SubscriptionFailure };

export interface SubscriptionVerifier {
  verify(proof: SubscriptionProof, now: Date): Promise<SubscriptionCheck>;
}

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
      /** The verified subscription, or `null` (dev bypass, or not required and not verified). */
      subscriber: { id: string } | null;
    }
  | { allow: false; code: "not_subscribed" | "device_limit" };

/**
 * Decides whether a reply request may go ahead on subscription grounds, and
 * records what it found in `fields` for the log.
 *
 * - The dev bypass (Simulator, never production) skips the check: the
 *   Simulator can't produce a transaction Apple signed.
 * - Otherwise the proof is verified and the attested key is bound to the
 *   subscription, at most `MAX_KEYS_PER_SUBSCRIPTION` keys each.
 * - When `COACH_REQUIRE_SUBSCRIPTION` is off, nothing here refuses a request:
 *   it only verifies and logs (shadow mode), so the check can be watched on
 *   real traffic before it's switched on.
 */
export async function checkSubscription(
  proof: SubscriptionProof | undefined,
  auth: Extract<AuthResult, { ok: true }>,
  deps: Deps,
  fields: Partial<LogEntry>,
): Promise<SubscriptionGate> {
  const required = deps.config.requireSubscription;
  if (auth.via === "bypass") {
    fields.subscription = "bypass";
    return { allow: true, subscriber: null };
  }
  if (proof === undefined) {
    fields.subscription = "none";
    return required ? { allow: false, code: "not_subscribed" } : { allow: true, subscriber: null };
  }

  const check = await deps.subscriptions().verify(proof, deps.now());
  if (!check.ok) {
    fields.subscription = check.reason;
    return required ? { allow: false, code: "not_subscribed" } : { allow: true, subscriber: null };
  }
  fields.sub = shortHash(check.id);
  fields.subEnv = check.environment;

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
    return required ? { allow: false, code: "device_limit" } : { allow: true, subscriber: null };
  }
  fields.subscription = "verified";
  return { allow: true, subscriber: { id: check.id } };
}
