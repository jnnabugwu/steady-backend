import { Redis } from "@upstash/redis";
import { StoreError, type BindResult, type CachedStatus, type CounterResult, type ProxyStore, type StoredKey } from "./store.js";

/**
 * Compare-and-set for an assertion counter: the new counter must be strictly
 * greater than the stored one. Lua, so the read and the write are one atomic
 * step (two requests can't both pass with the same counter).
 * Returns -1 for an unknown key, 0 for a stale counter, 1 when advanced.
 */
const ADVANCE_COUNTER = `
local current = redis.call('HGET', KEYS[1], 'counter')
if not current then return -1 end
if tonumber(ARGV[1]) <= tonumber(current) then return 0 end
redis.call('HSET', KEYS[1], 'counter', ARGV[1])
redis.call('EXPIRE', KEYS[1], ARGV[2])
return 1
`;

/**
 * Binds an attested key to a subscription: a sorted set of key hashes scored
 * by last use. Drops members idle past the cutoff, refreshes a member already
 * there, and adds a new one only while there's room. Lua, so the count and
 * the add are one atomic step.
 * ARGV: member, cutoff ms, now ms, max, idle ms. Returns 1 bound, 0 full.
 */
const BIND_SUBSCRIPTION_KEY = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[2])
if not redis.call('ZSCORE', KEYS[1], ARGV[1]) and redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[4]) then
  return 0
end
redis.call('ZADD', KEYS[1], ARGV[3], ARGV[1])
redis.call('PEXPIRE', KEYS[1], ARGV[5])
return 1
`;

/**
 * Gives back one count: DECR only if the counter is still there and above 0,
 * so a refund after the day rolled over can't create a negative counter with
 * no expiry. DECR keeps the key's TTL.
 */
const DECREMENT_COUNT = `
local current = tonumber(redis.call('GET', KEYS[1]))
if current and current > 0 then redis.call('DECR', KEYS[1]) end
return 0
`;

/**
 * INCR, and EXPIREAT only when the counter has no expiry yet (it was just
 * created): a later increment never moves it. Returns the new count.
 * ARGV: the expiry, Unix seconds.
 */
const INCREMENT_KEEPING_EXPIRY = `
local count = redis.call('INCR', KEYS[1])
if redis.call('TTL', KEYS[1]) == -1 then redis.call('EXPIREAT', KEYS[1], ARGV[1]) end
return count
`;

const challengeKey = (challenge: string) => `attest:challenge:${challenge}`;
const keyKey = (keyId: string) => `attest:key:${keyId}`;
const dailyKey = (key: string) => `coach:count:${key}`;
const subscriptionKeysKey = (subscriptionId: string) => `sub:keys:${subscriptionId}`;
const subscriptionStatusKey = (key: string) => `sub:status:${key}`;
const subscriptionStatusClaimKey = (key: string) => `sub:status-claim:${key}`;
const CACHED_STATUSES: readonly string[] = ["entitled", "not_entitled", "unknown"] satisfies CachedStatus[];

/**
 * A hash read with HGETALL, as field → value. Takes the flat array Upstash
 * returns with automaticDeserialization off (empty for a missing key), or an
 * object, in case a client version converts it after all.
 */
function fieldsOf(reply: unknown): Record<string, unknown> {
  if (Array.isArray(reply)) {
    const fields: Record<string, unknown> = {};
    for (let i = 0; i + 1 < reply.length; i += 2) fields[String(reply[i])] = reply[i + 1];
    return fields;
  }
  return typeof reply === "object" && reply !== null ? (reply as Record<string, unknown>) : {};
}

/** Waits for Redis. Any failure is a `StoreError`, so the log can say the store is what broke. */
const ask = async <T>(answer: Promise<T>): Promise<T> => {
  try {
    return await answer;
  } catch (error) {
    throw new StoreError(error);
  }
};

/** `ProxyStore` on Upstash Redis, over its REST API. */
export class UpstashStore implements ProxyStore {
  private readonly redis: Redis;

  constructor(url: string, token: string) {
    // Values stay strings: nothing is JSON-parsed behind our back.
    this.redis = new Redis({ url, token, automaticDeserialization: false });
  }

  async putChallenge(challenge: string, ttlSeconds: number): Promise<void> {
    await ask(this.redis.set(challengeKey(challenge), "1", { ex: ttlSeconds }));
  }

  async takeChallenge(challenge: string): Promise<boolean> {
    return (await ask(this.redis.getdel<string>(challengeKey(challenge)))) !== null;
  }

  async putKey(keyId: string, key: StoredKey, ttlSeconds: number): Promise<void> {
    await ask(
      this.redis
        .multi()
        .del(keyKey(keyId))
        .hset(keyKey(keyId), { publicKey: key.publicKey, counter: String(key.counter) })
        .expire(keyKey(keyId), ttlSeconds)
        .exec(),
    );
  }

  async getKey(keyId: string): Promise<StoredKey | null> {
    // With automaticDeserialization off, HGETALL skips its own conversion too
    // and returns Redis's flat [field, value, field, value, ...] array.
    const hash = fieldsOf(await ask(this.redis.hgetall(keyKey(keyId))));
    if (typeof hash.publicKey !== "string" || typeof hash.counter !== "string") return null;
    const counter = Number(hash.counter);
    if (!Number.isSafeInteger(counter)) return null;
    return { publicKey: hash.publicKey, counter };
  }

  async advanceCounter(keyId: string, counter: number, ttlSeconds: number): Promise<CounterResult> {
    const result = Number(
      await ask(this.redis.eval(ADVANCE_COUNTER, [keyKey(keyId)], [String(counter), String(ttlSeconds)])),
    );
    if (result === 1) return "advanced";
    if (result === 0) return "stale";
    return "unknown";
  }

  async incrementDaily(key: string, expireAtUnixSeconds: number): Promise<number> {
    // The expiry is the same instant for every increment in a day, so setting
    // it each time is idempotent.
    const [count] = await ask(
      this.redis
        .multi()
        .incr(dailyKey(key))
        .expireat(dailyKey(key), expireAtUnixSeconds)
        .exec<[number, number]>(),
    );
    return Number(count);
  }

  async incrementKeepingExpiry(key: string, expireAtUnixSeconds: number): Promise<number> {
    return Number(await ask(this.redis.eval(INCREMENT_KEEPING_EXPIRY, [dailyKey(key)], [String(expireAtUnixSeconds)])));
  }

  async decrementDaily(key: string): Promise<void> {
    await ask(this.redis.eval(DECREMENT_COUNT, [dailyKey(key)], []));
  }

  async getSubscriptionStatus(key: string): Promise<CachedStatus | null> {
    const value = await ask(this.redis.get<string>(subscriptionStatusKey(key)));
    return typeof value === "string" && CACHED_STATUSES.includes(value) ? (value as CachedStatus) : null;
  }

  async putSubscriptionStatus(key: string, status: CachedStatus, ttlSeconds: number): Promise<void> {
    await ask(this.redis.set(subscriptionStatusKey(key), status, { ex: ttlSeconds }));
  }

  async claimSubscriptionStatusCheck(key: string, ttlSeconds: number): Promise<boolean> {
    // SET NX answers "OK" when set, null when the claim already stands.
    return (await ask(this.redis.set(subscriptionStatusClaimKey(key), 1, { nx: true, ex: ttlSeconds }))) === "OK";
  }

  async bindSubscriptionKey(
    subscriptionId: string,
    member: string,
    nowMs: number,
    max: number,
    idleMs: number,
  ): Promise<BindResult> {
    const result = Number(
      await ask(
        this.redis.eval(
          BIND_SUBSCRIPTION_KEY,
          [subscriptionKeysKey(subscriptionId)],
          [member, String(nowMs - idleMs), String(nowMs), String(max), String(idleMs)],
        ),
      ),
    );
    return result === 1 ? "bound" : "full";
  }
}
