import { afterEach, describe, expect, test, vi } from "vitest";
import { failureReason } from "../src/failure.js";
import { StoreError } from "../src/store/store.js";
import { UpstashStore } from "../src/store/upstash.js";

/**
 * `UpstashStore` against a stubbed Upstash REST API, so the replies have the
 * shapes the real service sends. The other tests use `MemoryStore`, which is
 * why a key that registered and then read back as unknown went unnoticed
 * until a real device used Production.
 */

/** Answers each REST call with `{result}` from [reply], given the command. */
function stubUpstash(reply: (command: unknown[]) => unknown) {
  const fetchStub = vi.fn((_url: unknown, init?: RequestInit) => {
    const command = JSON.parse(init?.body as string) as unknown[];
    return Promise.resolve(
      new Response(JSON.stringify({ result: reply(command) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  });
  vi.stubGlobal("fetch", fetchStub);
  return fetchStub;
}

const store = () => new UpstashStore("https://example.upstash.io", "token");

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("when Redis fails", () => {
  const keyId = "a-made-up-key-id";
  const failing: [string, () => Promise<Response>][] = [
    ["an error reply", () => Promise.resolve(new Response(JSON.stringify({ error: "ERR max daily request limit exceeded" }), { status: 400 }))],
    ["no connection", () => Promise.reject(new TypeError("fetch failed"))],
  ];
  test.each(failing)("%s is a StoreError whose own message quotes nothing", async (_name, answer) => {
    vi.stubGlobal("fetch", vi.fn(answer));
    const calls = [
      store().getKey(keyId),
      store().takeChallenge(keyId),
      store().incrementDaily(keyId, 1),
      store().bindSubscriptionKey(keyId, "member", 1, 5, 1),
    ];
    for (const result of await Promise.allSettled(calls)) {
      const reason: unknown = result.status === "rejected" ? result.reason : undefined;
      expect(reason).toBeInstanceOf(StoreError);
      expect(String(reason)).not.toContain(keyId);
      expect(failureReason(reason)).toBe("store");
    }
  }, 30_000);
});

describe("UpstashStore.getKey", () => {
  test("reads a stored key from HGETALL's flat field/value reply", async () => {
    const fetchStub = stubUpstash(() => ["publicKey", "cHVibGljS2V5", "counter", "3"]);

    expect(await store().getKey("a2V5")).toEqual({ publicKey: "cHVibGljS2V5", counter: 3 });
    expect(JSON.parse(fetchStub.mock.calls[0]?.[1]?.body as string)).toEqual(["hgetall", "attest:key:a2V5"]);
  });

  test("a key that isn't there is null", async () => {
    stubUpstash(() => []);

    expect(await store().getKey("a2V5")).toBeNull();
  });

  test("a stored key missing a field, or with a bad counter, is null", async () => {
    stubUpstash(() => ["publicKey", "cHVibGljS2V5"]);
    expect(await store().getKey("a2V5")).toBeNull();

    stubUpstash(() => ["publicKey", "cHVibGljS2V5", "counter", "not a number"]);
    expect(await store().getKey("a2V5")).toBeNull();
  });

  test("the public key stays the stored string, never JSON-parsed", async () => {
    stubUpstash(() => ["publicKey", "12345", "counter", "0"]);

    expect(await store().getKey("a2V5")).toEqual({ publicKey: "12345", counter: 0 });
  });
});

describe("UpstashStore.incrementKeepingExpiry", () => {
  test("one EVAL on the daily counter's key: INCR, and EXPIREAT only when it has no expiry", async () => {
    // EVAL goes through Upstash's auto-pipeline: a list of commands in, a list of {result} out.
    const sent: unknown[][] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(init?.body as string) as unknown[];
        const commands = (Array.isArray(body[0]) ? body : [body]) as unknown[][];
        sent.push(...commands);
        const results = commands.map(() => ({ result: 2 }));
        return Promise.resolve(new Response(JSON.stringify(Array.isArray(body[0]) ? results : results[0]), { status: 200 }));
      }),
    );

    expect(await store().incrementKeepingExpiry("food-id:described:sub:abc", 1_800_000_000)).toBe(2);
    expect(sent).toHaveLength(1);
    const [command] = sent as [unknown[]];
    expect(String(command[0]).toLowerCase()).toBe("eval");
    expect(command.slice(2)).toEqual([1, "coach:count:food-id:described:sub:abc", "1800000000"]);
    const script = String(command[1]);
    expect(script).toContain("redis.call('INCR', KEYS[1])");
    expect(script).toContain("redis.call('TTL', KEYS[1]) == -1");
    expect(script).toContain("redis.call('EXPIREAT', KEYS[1], ARGV[1])");
  });
});
