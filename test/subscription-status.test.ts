import { generateKeyPairSync } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type { LogEntry } from "../src/log.js";
import { UpstashStore } from "../src/store/upstash.js";
import { APP_STORE_API, AppStoreStatusSource, statusFrom } from "../src/subscription/app-store-status.js";
import {
  checkSubscription,
  STATUS_RECHECK_SECONDS,
  STATUS_UNKNOWN_SECONDS,
  type StatusAnswer,
  type SubscriptionStatusSource,
  type VerifiedSubscription,
} from "../src/subscription/subscription.js";
import { createAppStoreFixture, TEST_BUNDLE_ID, type AppStoreFixture } from "./helpers/app-store-fixtures.js";
import { makeDeps, TEST_NOW } from "./helpers/harness.js";

let store: AppStoreFixture;
beforeAll(async () => {
  store = await createAppStoreFixture();
});

afterEach(() => vi.unstubAllGlobals());

const SANDBOX_SUB: VerifiedSubscription = {
  id: "app_store:sandbox:2000000999000001",
  storeSubscriptionId: "2000000999000001",
  transactionId: "2000000999000002",
  entitledUntil: TEST_NOW.getTime() + 1000,
  environment: "sandbox",
};

describe("Apple's status codes", () => {
  const groups = (status: number, originalTransactionId = "2000000999000001") => [
    { subscriptionGroupIdentifier: "21800000", lastTransactions: [{ originalTransactionId, status }] },
  ];

  test.each([
    [1, "entitled"], // active
    [4, "entitled"], // billing grace period
    [2, "not_entitled"], // expired
    [3, "not_entitled"], // billing retry
    [5, "not_entitled"], // revoked (refunded)
    [9, "unknown"], // a status Apple adds later
  ] as const)("%i → %s", (status, expected) => {
    expect(statusFrom(groups(status), "2000000999000001")).toBe(expected);
  });

  test("a reply without this subscription is unknown, not a refusal", () => {
    expect(statusFrom(groups(5, "someone-else"), "2000000999000001")).toBe("unknown");
    expect(statusFrom([], "2000000999000001")).toBe("unknown");
  });
});

describe("AppStoreStatusSource (stubbed App Store Server API)", () => {
  // A throwaway P-256 key in the In-App Purchase key's format (PKCS#8 PEM).
  const privateKey = generateKeyPairSync("ec", { namedCurve: "P-256" })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
  const source = () => new AppStoreStatusSource({ privateKey, keyId: "TESTKEYID1", issuerId: "issuer-uuid" }, TEST_BUNDLE_ID);

  const reply = (status: number, environment = "Sandbox") =>
    new Response(
      JSON.stringify({
        environment,
        bundleId: TEST_BUNDLE_ID,
        data: [
          {
            subscriptionGroupIdentifier: "21800000",
            lastTransactions: [{ originalTransactionId: "2000000999000001", status, signedTransactionInfo: "x", signedRenewalInfo: "y" }],
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  test("asks the sandbox API for a sandbox subscription, with a bearer token, and reads its status", async () => {
    const fetchStub = vi.fn<typeof fetch>(() => Promise.resolve(reply(5)));
    vi.stubGlobal("fetch", fetchStub);
    expect(await source().status(SANDBOX_SUB)).toBe("not_entitled");
    const [url, init] = fetchStub.mock.calls[0] ?? [];
    expect(url).toBe(`${APP_STORE_API.sandbox}/inApps/v1/subscriptions/2000000999000001`);
    expect(new Headers(init?.headers).get("authorization")).toMatch(/^Bearer [\w-]+\.[\w-]+\.[\w-]+$/);
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  test("the production API for a production subscription", async () => {
    const fetchStub = vi.fn<typeof fetch>(() => Promise.resolve(reply(1, "Production")));
    vi.stubGlobal("fetch", fetchStub);
    expect(await source().status({ ...SANDBOX_SUB, environment: "production" })).toBe("entitled");
    expect(fetchStub.mock.calls[0]?.[0]).toMatch(new RegExp(`^${APP_STORE_API.production}/`));
  });

  test("an error status, a network failure or a timeout is unknown", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(new Response(JSON.stringify({ errorCode: 4040010, errorMessage: "not found" }), { status: 404 })),
    );
    expect(await source().status(SANDBOX_SUB)).toBe("unknown");
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("fetch failed")));
    expect(await source().status(SANDBOX_SUB)).toBe("unknown");
    vi.stubGlobal("fetch", () => Promise.reject(new DOMException("timed out", "TimeoutError")));
    expect(await source().status(SANDBOX_SUB)).toBe("unknown");
  });
});

describe("the daily recheck in checkSubscription", () => {
  const REQUIRED = { COACH_REQUIRE_SUBSCRIPTION: "true" };
  const attested = { ok: true as const, subject: "key-a", via: "assertion" as const };

  /** A status source that answers from a script and counts what it's asked. */
  const scripted = (...answers: StatusAnswer[]) => {
    const asked: VerifiedSubscription[] = [];
    const source: SubscriptionStatusSource = {
      status: (subscription) => {
        asked.push(subscription);
        return Promise.resolve(answers.shift() ?? "entitled");
      },
    };
    return { source, asked };
  };

  const check = async (deps: ReturnType<typeof makeDeps>, fields: Partial<LogEntry> = {}, transactionId?: string) => {
    const signedTransaction = await store.transaction(transactionId === undefined ? {} : { transactionId });
    const result = await checkSubscription({ store: "app_store", signedTransaction }, attested, deps, fields);
    return { result, fields };
  };

  test("refunded since the transaction was signed: not_subscribed, logged", async () => {
    const { source } = scripted("not_entitled");
    const deps = makeDeps({ env: REQUIRED, storeRoots: [store.rootPem], status: source });
    expect(await check(deps)).toMatchObject({
      result: { allow: false, code: "not_subscribed" },
      fields: { subscription: "store_not_entitled", recheck: "not_entitled" },
    });
  });

  test("asked at most once a day per transaction", async () => {
    const { source, asked } = scripted("entitled", "not_entitled");
    const deps = makeDeps({ env: REQUIRED, storeRoots: [store.rootPem], status: source });
    expect((await check(deps)).result.allow).toBe(true);
    expect((await check(deps)).result.allow).toBe(true);
    expect(asked).toHaveLength(1);
    deps.clock.now = new Date(TEST_NOW.getTime() + STATUS_RECHECK_SECONDS * 1000);
    expect((await check(deps)).result).toEqual({ allow: false, code: "not_subscribed" });
    expect(asked).toHaveLength(2);
  });

  test("a new purchase after a refund is asked about afresh, not refused for a day", async () => {
    const { source, asked } = scripted("not_entitled", "entitled");
    const deps = makeDeps({ env: REQUIRED, storeRoots: [store.rootPem], status: source });
    expect((await check(deps)).result.allow).toBe(false);
    expect((await check(deps, {}, "2000000999000050")).result.allow).toBe(true);
    expect(asked.map((s) => s.transactionId)).toEqual(["2000000999000002", "2000000999000050"]);
  });

  test("Apple not answering lets the signed transaction decide, and isn't asked again for an hour", async () => {
    const { source, asked } = scripted("unknown", "unknown");
    const deps = makeDeps({ env: REQUIRED, storeRoots: [store.rootPem], status: source });
    expect(await check(deps)).toMatchObject({ result: { allow: true }, fields: { recheck: "unknown", subscription: "verified" } });
    await check(deps);
    expect(asked).toHaveLength(1);
    deps.clock.now = new Date(TEST_NOW.getTime() + STATUS_UNKNOWN_SECONDS * 1000);
    await check(deps);
    expect(asked).toHaveLength(2);
  });

  test("concurrent requests when the cache is empty ask Apple once", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    const source: SubscriptionStatusSource = {
      status: async () => {
        calls += 1;
        await gate;
        return "entitled";
      },
    };
    const deps = makeDeps({ env: REQUIRED, storeRoots: [store.rootPem], status: source });
    // Apple answers only once both requests have tried to claim the recheck.
    let bothClaimed!: () => void;
    const claimed = new Promise<void>((resolve) => (bothClaimed = resolve));
    let claims = 0;
    const claim = deps.memory.claimSubscriptionStatusCheck.bind(deps.memory);
    deps.memory.claimSubscriptionStatusCheck = async (key, ttl) => {
      const result = await claim(key, ttl);
      if (++claims === 2) bothClaimed();
      return result;
    };
    const first = check(deps);
    const second = check(deps, {});
    await claimed;
    release();
    const results = await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(results.map((r) => r.result.allow)).toEqual([true, true]);
    expect(results.map((r) => r.fields.recheck).sort()).toEqual(["entitled", "in_flight"]);
  });

  test("a Redis failure never fails a valid proof: the signed transaction decides", async () => {
    const { source, asked } = scripted("not_entitled");
    const deps = makeDeps({ env: REQUIRED, storeRoots: [store.rootPem], status: source });
    deps.memory.getSubscriptionStatus = () => Promise.reject(new Error("redis down"));
    expect(await check(deps)).toMatchObject({ result: { allow: true }, fields: { recheck: "cache_error", subscription: "verified" } });
    expect(asked).toHaveLength(0);
  });

  test("a failed cache write still uses Apple's answer", async () => {
    const { source } = scripted("not_entitled");
    const deps = makeDeps({ env: REQUIRED, storeRoots: [store.rootPem], status: source });
    deps.memory.putSubscriptionStatus = () => Promise.reject(new Error("redis down"));
    expect(await check(deps)).toMatchObject({
      result: { allow: false, code: "not_subscribed" },
      fields: { recheck: "not_entitled" },
    });
  });

  test("without an In-App Purchase key the recheck is skipped, and logged as such", async () => {
    const deps = makeDeps({ env: REQUIRED, storeRoots: [store.rootPem] });
    expect(await check(deps)).toMatchObject({ result: { allow: true }, fields: { recheck: "not_configured" } });
  });

  test("shadow mode: a refund is logged, not refused", async () => {
    const { source } = scripted("not_entitled");
    const deps = makeDeps({ storeRoots: [store.rootPem], status: source });
    expect(await check(deps)).toMatchObject({
      result: { allow: true, subscriber: null },
      fields: { subscription: "store_not_entitled" },
    });
  });

  test("an invalid proof never reaches the store", async () => {
    const { source, asked } = scripted();
    const deps = makeDeps({ env: REQUIRED, storeRoots: [store.rootPem], status: source });
    const signedTransaction = await store.transaction({ expiresDate: TEST_NOW.getTime() - 1 });
    await checkSubscription({ store: "app_store", signedTransaction }, attested, deps, {});
    expect(asked).toHaveLength(0);
  });
});

describe("UpstashStore subscription status", () => {
  test("the recheck claim is SET NX with a TTL: OK is claimed, null is taken", async () => {
    const replies: unknown[] = ["OK", null];
    const sent: unknown[] = [];
    vi.stubGlobal("fetch", (url: unknown, init?: RequestInit) => {
      const pipelined = String(url).endsWith("/pipeline");
      const body = JSON.parse(init?.body as string) as unknown[];
      const commands = pipelined ? body : [body];
      sent.push(...commands);
      const results = commands.map(() => ({ result: replies.shift() }));
      return Promise.resolve(new Response(JSON.stringify(pipelined ? results : results[0]), { status: 200 }));
    });
    const upstash = new UpstashStore("https://example.upstash.io", "token");
    expect(await upstash.claimSubscriptionStatusCheck("s:t", 10)).toBe(true);
    expect(await upstash.claimSubscriptionStatusCheck("s:t", 10)).toBe(false);
    expect(sent[0]).toEqual(["set", "sub:status-claim:s:t", 1, "nx", "ex", 10]);
  });

  test("reads back only a known status; anything else is a miss", async () => {
    const replies: unknown[] = ["not_entitled", "garbage", null];
    vi.stubGlobal("fetch", (url: unknown, init?: RequestInit) => {
      const pipelined = String(url).endsWith("/pipeline");
      const sent = JSON.parse(init?.body as string) as unknown[];
      const results = (pipelined ? sent : [sent]).map(() => ({ result: replies.shift() }));
      return Promise.resolve(new Response(JSON.stringify(pipelined ? results : results[0]), { status: 200 }));
    });
    const upstash = new UpstashStore("https://example.upstash.io", "token");
    expect(await upstash.getSubscriptionStatus("s:t")).toBe("not_entitled");
    expect(await upstash.getSubscriptionStatus("s:t")).toBeNull();
    expect(await upstash.getSubscriptionStatus("s:t")).toBeNull();
  });
});

/**
 * A real Get All Subscription Statuses reply from Apple's sandbox, recorded
 * with `scripts/record-transaction.ts` alongside the signed transaction.
 * Skipped until it's recorded.
 */
const REAL = new URL("./fixtures/sandbox-status.json", import.meta.url);
describe.skipIf(!existsSync(REAL))("a real sandbox status reply from Apple", () => {
  test("has this subscription, with a status we understand", () => {
    const { response, originalTransactionId } = JSON.parse(readFileSync(REAL, "utf8")) as {
      response: { data: Parameters<typeof statusFrom>[0] };
      originalTransactionId: string;
    };
    expect(statusFrom(response.data, originalTransactionId)).not.toBe("unknown");
  });
});
