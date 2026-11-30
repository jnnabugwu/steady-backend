import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { replyClientData } from "../src/attest/assertion.js";
import { toBase64, utf8 } from "../src/attest/bytes.js";
import { HEADERS } from "../src/auth.js";
import { handleChallenge, handleRegister } from "../src/handlers/attest.js";
import { handleReply } from "../src/handlers/reply.js";
import type { LogEntry } from "../src/log.js";
import { MemoryStore } from "../src/store/memory.js";
import { UpstashStore } from "../src/store/upstash.js";
import {
  checkSubscription,
  MAX_KEYS_PER_SUBSCRIPTION,
  SUBSCRIPTION_KEY_IDLE_MS,
} from "../src/subscription/subscription.js";
import { createAppStoreFixture, type AppStoreFixture } from "./helpers/app-store-fixtures.js";
import { createAttestFixture, type AttestFixture } from "./helpers/attest-fixtures.js";
import { bypassRequest, chatBody, makeDeps, readSse, TEST_NOW, type TestDeps } from "./helpers/harness.js";

let store: AppStoreFixture;
let device: AttestFixture;
beforeAll(async () => {
  [store, device] = await Promise.all([createAppStoreFixture(), createAttestFixture()]);
});

const REQUIRED = { COACH_REQUIRE_SUBSCRIPTION: "true" };
const attested = (subject: string) => ({ ok: true as const, subject, via: "assertion" as const });
const proof = async (fields = {}) => ({ store: "app_store" as const, signedTransaction: await store.transaction(fields) });

const gate = async (deps: TestDeps, subject: string, sent: Awaited<ReturnType<typeof proof>> | undefined) => {
  const fields: Partial<LogEntry> = {};
  const result = await checkSubscription(sent, attested(subject), deps, fields);
  return { result, fields };
};

describe("required (COACH_REQUIRE_SUBSCRIPTION=true)", () => {
  test("a verified subscription goes ahead, with its id; the log has only its hash", async () => {
    const deps = makeDeps({ env: REQUIRED, storeRoots: [store.rootPem] });
    const { result, fields } = await gate(deps, "key-a", await proof());
    expect(result).toEqual({ allow: true, subscriber: { id: "app_store:sandbox:2000000999000001" } });
    expect(fields).toMatchObject({ subscription: "verified", subEnv: "sandbox" });
    expect(fields.sub).toMatch(/^[0-9a-f]{12}$/);
    expect(JSON.stringify(fields)).not.toContain("2000000999000001");
  });

  test("no proof: not_subscribed", async () => {
    const deps = makeDeps({ env: REQUIRED, storeRoots: [store.rootPem] });
    expect(await gate(deps, "key-a", undefined)).toEqual({
      result: { allow: false, code: "not_subscribed" },
      fields: { subscription: "none" },
    });
  });

  test("a proof that doesn't count: not_subscribed, with why in the log", async () => {
    const deps = makeDeps({ env: REQUIRED, storeRoots: [store.rootPem] });
    const { result, fields } = await gate(deps, "key-a", await proof({ expiresDate: TEST_NOW.getTime() - 1 }));
    expect(result).toEqual({ allow: false, code: "not_subscribed" });
    expect(fields).toEqual({ subscription: "expired" });
  });

  test(`at most ${MAX_KEYS_PER_SUBSCRIPTION} attested keys per subscription; one already bound keeps working`, async () => {
    const deps = makeDeps({ env: REQUIRED, storeRoots: [store.rootPem] });
    const sent = await proof();
    for (let i = 1; i <= MAX_KEYS_PER_SUBSCRIPTION; i++) {
      expect((await gate(deps, `key-${i}`, sent)).result.allow).toBe(true);
    }
    expect(await gate(deps, "key-6", sent)).toMatchObject({
      result: { allow: false, code: "device_limit" },
      fields: { subscription: "device_limit" },
    });
    expect((await gate(deps, "key-1", sent)).result.allow).toBe(true);
  });

  test("a key unused for 30 days stops counting, so a new phone can take its place", async () => {
    const deps = makeDeps({ env: REQUIRED, storeRoots: [store.rootPem] });
    // A subscription that's still active 31 days on (a yearly plan).
    const sent = await proof({ productId: "steady_yearly", expiresDate: TEST_NOW.getTime() + 300 * 24 * 3600 * 1000 });
    for (let i = 1; i <= MAX_KEYS_PER_SUBSCRIPTION; i++) await gate(deps, `old-${i}`, sent);
    deps.clock.now = new Date(TEST_NOW.getTime() + SUBSCRIPTION_KEY_IDLE_MS + 1000);
    expect((await gate(deps, "new-phone", sent)).result.allow).toBe(true);
  });

  test("the dev bypass skips the check (the Simulator can't produce an Apple-signed transaction)", async () => {
    const deps = makeDeps({ env: REQUIRED });
    const fields: Partial<LogEntry> = {};
    const result = await checkSubscription(undefined, { ok: true, subject: "dev-bypass", via: "bypass" }, deps, fields);
    expect(result).toEqual({ allow: true, subscriber: null });
    expect(fields).toEqual({ subscription: "bypass" });
  });
});

describe("shadow mode (COACH_REQUIRE_SUBSCRIPTION unset): verifies and logs, never refuses", () => {
  test("no proof, a bad proof and a full device cap all go ahead, logged", async () => {
    const deps = makeDeps({ storeRoots: [store.rootPem] });
    expect(await gate(deps, "key-a", undefined)).toEqual({ result: { allow: true, subscriber: null }, fields: { subscription: "none" } });
    expect(await gate(deps, "key-a", await proof({ revocationDate: 1 }))).toEqual({
      result: { allow: true, subscriber: null },
      fields: { subscription: "revoked" },
    });
    const sent = await proof();
    for (let i = 1; i <= MAX_KEYS_PER_SUBSCRIPTION; i++) await gate(deps, `key-${i}`, sent);
    expect(await gate(deps, "key-6", sent)).toMatchObject({
      result: { allow: true, subscriber: null },
      fields: { subscription: "device_limit" },
    });
  });

  test("a verified subscription is still recognised", async () => {
    const deps = makeDeps({ storeRoots: [store.rootPem] });
    expect((await gate(deps, "key-a", await proof())).result).toEqual({
      allow: true,
      subscriber: { id: "app_store:sandbox:2000000999000001" },
    });
  });
});

describe("POST /api/coach/reply with the subscription required", () => {
  const getChallenge = async (deps: TestDeps) =>
    ((await (await handleChallenge(new Request("https://proxy.test/api/attest/challenge"), deps)).json()) as { challenge: string })
      .challenge;

  const registeredDeps = async () => {
    const deps = makeDeps({ env: REQUIRED, roots: [device.rootPem], storeRoots: [store.rootPem] });
    const challenge = await getChallenge(deps);
    const body = JSON.stringify({ keyId: device.keyId, attestation: toBase64(await device.attestation(challenge)), challenge });
    const registered = await handleRegister(new Request("https://proxy.test/api/attest/register", { method: "POST", body }), deps);
    expect(registered.status).toBe(204);
    return deps;
  };

  const signedReply = async (deps: TestDeps, body: string, counter: number) => {
    const challenge = await getChallenge(deps);
    const assertion = device.assertion(replyClientData(challenge, utf8(body)), counter);
    return new Request("https://proxy.test/api/coach/reply", {
      method: "POST",
      headers: { [HEADERS.keyId]: device.keyId, [HEADERS.assertion]: toBase64(assertion), [HEADERS.challenge]: challenge },
      body,
    });
  };

  test("with a verified subscription in the signed body, the reply streams", async () => {
    const deps = await registeredDeps();
    const body = chatBody({ subscription: await proof() });
    const events = await readSse(await handleReply(await signedReply(deps, body, 1), deps));
    expect(events.at(-1)?.event).toBe("done");
    expect(deps.logs.at(-1)).toMatchObject({ status: 200, subscription: "verified", subEnv: "sandbox" });
    expect(deps.fake.calls).toHaveLength(1);
  });

  test("without one: 402 not_subscribed, and Anthropic is never called", async () => {
    const deps = await registeredDeps();
    const response = await handleReply(await signedReply(deps, chatBody(), 1), deps);
    expect(response.status).toBe(402);
    expect(await readSse(response)).toEqual([{ event: "error", data: { code: "not_subscribed" } }]);
    expect(deps.logs.at(-1)).toMatchObject({ code: "not_subscribed", subscription: "none" });
    expect(deps.fake.calls).toHaveLength(0);
  });

  test("a sixth device: 403 device_limit", async () => {
    const deps = await registeredDeps();
    const sent = await proof();
    const id = "app_store:sandbox:2000000999000001";
    for (let i = 1; i <= MAX_KEYS_PER_SUBSCRIPTION; i++) {
      await deps.memory.bindSubscriptionKey(id, `other-${i}`, TEST_NOW.getTime(), MAX_KEYS_PER_SUBSCRIPTION, SUBSCRIPTION_KEY_IDLE_MS);
    }
    const response = await handleReply(await signedReply(deps, chatBody({ subscription: sent }), 1), deps);
    expect(response.status).toBe(403);
    expect(await readSse(response)).toEqual([{ event: "error", data: { code: "device_limit" } }]);
  });

  test("the proof is inside the signed body: swapping it in after signing fails attestation", async () => {
    const deps = await registeredDeps();
    const request = await signedReply(deps, chatBody(), 1);
    const swapped = new Request(request.url, {
      method: "POST",
      headers: request.headers,
      body: chatBody({ subscription: await proof() }),
    });
    const response = await handleReply(swapped, deps);
    expect(response.status).toBe(401);
  });

  test("limits are per subscription: past the chat limit, rate_limited with scope chat; the weekly check-in still works", async () => {
    const deps = await registeredDeps();
    deps.config.chatDailyLimit = 1;
    const sent = await proof();
    const first = await readSse(await handleReply(await signedReply(deps, chatBody({ subscription: sent }), 1), deps));
    expect(first.at(-1)?.event).toBe("done");

    const limited = await handleReply(await signedReply(deps, chatBody({ subscription: sent }), 2), deps);
    expect(limited.status).toBe(429);
    expect(await readSse(limited)).toEqual([
      { event: "error", data: { code: "rate_limited", retryAfter: 12 * 3600, scope: "chat" } },
    ]);

    const weekly = chatBody({ kind: "weekly", turns: [{ role: "app", topic: "logging" }], subscription: sent });
    const events = await readSse(await handleReply(await signedReply(deps, weekly, 3), deps));
    expect(events.at(-1)?.event).toBe("done");
  });

  test("the dev bypass still works without a proof", async () => {
    const deps = makeDeps({ env: REQUIRED });
    const events = await readSse(await handleReply(bypassRequest(chatBody()), deps));
    expect(events.at(-1)?.event).toBe("done");
    expect(deps.logs.at(-1)).toMatchObject({ subscription: "bypass" });
  });

  test("a malformed subscription field is a bad request", async () => {
    const deps = makeDeps({ env: REQUIRED });
    for (const subscription of [{ store: "play_store", signedTransaction: "x" }, { store: "app_store" }, "jws", { store: "app_store", signedTransaction: "" }]) {
      const response = await handleReply(bypassRequest(chatBody({ subscription })), deps);
      expect(response.status).toBe(400);
    }
  });
});

describe("binding keys to a subscription", () => {
  const now = TEST_NOW.getTime();

  test("MemoryStore: refreshes a known key, refuses a new one when full, drops idle ones", async () => {
    const memory = new MemoryStore(() => now);
    for (const k of ["a", "b"]) expect(await memory.bindSubscriptionKey("s", k, now, 2, 1000)).toBe("bound");
    expect(await memory.bindSubscriptionKey("s", "c", now, 2, 1000)).toBe("full");
    expect(await memory.bindSubscriptionKey("s", "a", now + 500, 2, 1000)).toBe("bound");
    // b was last used at `now`; at now + 1000 it's idle, a isn't.
    expect(await memory.bindSubscriptionKey("s", "c", now + 1000, 2, 1000)).toBe("bound");
    expect(await memory.bindSubscriptionKey("s", "d", now + 1000, 2, 1000)).toBe("full");
  });

  describe("UpstashStore (stubbed REST API)", () => {
    afterEach(() => vi.unstubAllGlobals());

    test("runs the bind script on the subscription's sorted set, with the cutoff, and maps its reply", async () => {
      const replies = [1, 0];
      const commands: unknown[][] = [];
      // The client sends EVAL through its auto-pipeline (POST /pipeline, a
      // list of commands, answered with a list of {result}).
      const fetchStub = vi.fn((url: unknown, init?: RequestInit) => {
        const body = JSON.parse(init?.body as string) as unknown[];
        const pipelined = String(url).endsWith("/pipeline");
        const sent = pipelined ? (body as unknown[][]) : [body];
        commands.push(...sent);
        const results = sent.map(() => ({ result: replies.shift() }));
        return Promise.resolve(new Response(JSON.stringify(pipelined ? results : results[0]), { status: 200 }));
      });
      vi.stubGlobal("fetch", fetchStub);
      const upstash = new UpstashStore("https://example.upstash.io", "token");
      expect(await upstash.bindSubscriptionKey("app_store:sandbox:1", "abc", 5000, 5, 1000)).toBe("bound");
      expect(await upstash.bindSubscriptionKey("app_store:sandbox:1", "abc", 5000, 5, 1000)).toBe("full");
      const command = commands[0] ?? [];
      expect(String(command[0]).toLowerCase()).toBe("eval");
      expect(command.slice(2)).toEqual([1, "sub:keys:app_store:sandbox:1", "abc", "4000", "5000", "5", "1000"]);
    });
  });
});
