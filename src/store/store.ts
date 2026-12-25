/**
 * What the proxy keeps in Redis. No conversation text, ever: one-time
 * challenges, each attested key's public key and counter, daily request
 * counts, how many times each food estimate's `requestId` was taken (a
 * random id the app made, never anything from the meal), which attested
 * keys have used each subscription, and the groups endpoints' daily counts
 * (by attested key for new members, by member after that, never both, and by a
 * scrambled address for wrong invite codes). Production uses Upstash (`upstash.ts`); tests use `memory.ts`.
 */

/** An attested App Attest key. */
export interface StoredKey {
  /** The key's public key, SubjectPublicKeyInfo DER, base64. */
  publicKey: string;
  /** The last assertion counter accepted (0 right after attestation). */
  counter: number;
}

export type CounterResult = "advanced" | "stale" | "unknown";

export type BindResult = "bound" | "full";

/** A store's answer about a subscription, as cached (`StatusAnswer`). */
export type CachedStatus = "entitled" | "not_entitled" | "unknown";

export interface ProxyStore {
  /** Stores a one-time challenge for `ttlSeconds`. */
  putChallenge(challenge: string, ttlSeconds: number): Promise<void>;
  /**
   * Deletes `challenge` and says whether it was there (live and unused).
   * Atomic, so a challenge can only ever be taken once.
   */
  takeChallenge(challenge: string): Promise<boolean>;
  /** Stores (or replaces) an attested key, kept for `ttlSeconds`. */
  putKey(keyId: string, key: StoredKey, ttlSeconds: number): Promise<void>;
  getKey(keyId: string): Promise<StoredKey | null>;
  /**
   * Sets the key's counter to `counter` if it's strictly greater than the
   * stored one, and refreshes its TTL. Atomic. `stale` if it isn't greater (a
   * replay), `unknown` if the key isn't stored.
   */
  advanceCounter(keyId: string, counter: number, ttlSeconds: number): Promise<CounterResult>;
  /**
   * Adds one to the counter at `key` and returns the new count. The counter
   * expires at `expireAtUnixSeconds` (set when it's created).
   */
  incrementDaily(key: string, expireAtUnixSeconds: number): Promise<number>;
  /**
   * As `incrementDaily`, but the expiry is set only when the counter has
   * none (it was just created), so a later increment never moves it. For a
   * food estimate's `requestId`, whose counter outlives a day by a little and
   * must not be stretched by being reused. `decrementDaily` gives it back.
   */
  incrementKeepingExpiry(key: string, expireAtUnixSeconds: number): Promise<number>;
  /**
   * Takes one off the counter at `key`, keeping its expiry: a count given
   * back. Does nothing if the counter has expired or is already 0. Atomic.
   */
  decrementDaily(key: string): Promise<void>;
  /** The cached store status for `key` (a subscription and transaction), or `null`. */
  getSubscriptionStatus(key: string): Promise<CachedStatus | null>;
  /** Caches a store status for `key`, for `ttlSeconds`. */
  putSubscriptionStatus(key: string, status: CachedStatus, ttlSeconds: number): Promise<void>;
  /**
   * Claims the store recheck for `key` for `ttlSeconds`: `true` for the one
   * caller that gets it, `false` while another's claim stands. Atomic, so
   * concurrent requests after the cache expires ask the store only once.
   */
  claimSubscriptionStatusCheck(key: string, ttlSeconds: number): Promise<boolean>;
  /**
   * Records that `member` (an attested key's hash) used subscription
   * `subscriptionId` at `nowMs`. Members unused for `idleMs` are dropped
   * first. A member already there is refreshed; a new one is added unless
   * `max` members are already there (`full`). Atomic, so two new devices
   * can't both take the last place. The set expires `idleMs` after its last
   * use.
   */
  bindSubscriptionKey(subscriptionId: string, member: string, nowMs: number, max: number, idleMs: number): Promise<BindResult>;
}

/** The store couldn't answer. The cause stays off the logs: Upstash's message quotes the command. */
export class StoreError extends Error {
  override name = "StoreError";
  constructor(cause: unknown) {
    super("the store failed", { cause });
  }
}
