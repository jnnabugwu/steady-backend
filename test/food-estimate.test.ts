import { randomUUID } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { replyClientData } from "../src/attest/assertion.js";
import { toBase64, utf8 } from "../src/attest/bytes.js";
import { HEADERS } from "../src/auth.js";
import { readConfig } from "../src/config.js";
import { FOOD_MODEL } from "../src/food/estimate.js";
import { FOOD_ESTIMATE, foodLocaleNote } from "../src/food/instructions.js";
import { FOOD_MAX_BODY_BYTES, PHOTO_MAX_BYTES } from "../src/food/request.js";
import { handleChallenge, handleRegister } from "../src/handlers/attest.js";
import { FOOD_DEADLINE_MS, handleFoodEstimate } from "../src/handlers/food.js";
import { handleReply } from "../src/handlers/reply.js";
import {
  checkFoodLimits,
  FOOD_FREE_RETRIES_DAILY,
  FOOD_FREE_RETRIES_PER_REQUEST_ID,
  FOOD_REQUEST_ID_GRACE_SECONDS,
  refundCounts,
} from "../src/rate-limit.js";
import { MemoryStore } from "../src/store/memory.js";
import { MAX_KEYS_PER_SUBSCRIPTION, SUBSCRIPTION_KEY_IDLE_MS } from "../src/subscription/subscription.js";
import { createAppStoreFixture, type AppStoreFixture } from "./helpers/app-store-fixtures.js";
import { createAttestFixture, type AttestFixture } from "./helpers/attest-fixtures.js";
import { FakeFoodModel, FOOD_THINKING_TEXT, jpegBytes, sampleEstimate, type FoodScript } from "./helpers/fake-food.js";
import { httpError } from "./helpers/fake-upstream.js";
import { chatBody, makeDeps, TEST_NOW, testConfig, type TestDeps } from "./helpers/harness.js";

/**
 * `POST /api/food/estimate`. The main path runs the way a real iPhone's
 * request does: a key registered with an attestation, an assertion over the
 * exact body, and a signed subscription transaction, with no dev bypass. The
 * App Attest and App Store fixtures are built from our reading of Apple's
 * formats (README.md, "App Attest verification" and "Subscription check"),
 * and the model is a scripted fake (`helpers/fake-food.ts`).
 */

let store: AppStoreFixture;
let device: AttestFixture;
let secondDevice: AttestFixture;
beforeAll(async () => {
  [store, device, secondDevice] = await Promise.all([createAppStoreFixture(), createAttestFixture(), createAttestFixture()]);
});

afterEach(() => {
  vi.useRealTimers();
});

/** The verified subscription's id in the limit keys: store, environment, original transaction id. */
const SUB = "app_store:sandbox:2000000999000001";
const DAY = "2026-11-02";

const proof = async () => ({ store: "app_store" as const, signedTransaction: await store.transaction() });
const photo = (size = 64) => jpegBytes(size).toString("base64");
/** A described meal's body: a fresh `requestId` each time unless one is given, as a new meal in the app. */
const described = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({ text: "two scrambled eggs and a slice of toast", locale: "en-US", requestId: randomUUID(), ...fields });
const photographed = (fields: Record<string, unknown> = {}) =>
  JSON.stringify({ photo: photo(), locale: "en-US", requestId: randomUUID(), ...fields });

const getChallenge = async (deps: TestDeps) =>
  ((await (await handleChallenge(new Request("https://proxy.test/api/attest/challenge"), deps)).json()) as { challenge: string })
    .challenge;

const register = async (deps: TestDeps, fixture: AttestFixture) => {
  const challenge = await getChallenge(deps);
  const body = JSON.stringify({ keyId: fixture.keyId, attestation: toBase64(await fixture.attestation(challenge)), challenge });
  const response = await handleRegister(new Request("https://proxy.test/api/attest/register", { method: "POST", body }), deps);
  expect(response.status).toBe(204);
};

/** Deps with `device` (and optionally `secondDevice`) registered, trusting both test CAs. */
const registeredDeps = async (options: { env?: Record<string, string>; food?: FakeFoodModel; both?: boolean } = {}) => {
  const deps = makeDeps({
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.food === undefined ? {} : { food: options.food }),
    roots: [device.rootPem, secondDevice.rootPem],
    storeRoots: [store.rootPem],
  });
  await register(deps, device);
  if (options.both === true) await register(deps, secondDevice);
  return deps;
};

/** A request signed the way the app signs it: an assertion over the challenge and these exact bytes. */
const signed = async (
  deps: TestDeps,
  body: string,
  counter: number,
  options: { fixture?: AttestFixture; send?: string; path?: string } = {},
) => {
  const fixture = options.fixture ?? device;
  const challenge = await getChallenge(deps);
  const assertion = fixture.assertion(replyClientData(challenge, utf8(body)), counter);
  return new Request(`https://proxy.test${options.path ?? "/api/food/estimate"}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [HEADERS.keyId]: fixture.keyId,
      [HEADERS.assertion]: toBase64(assertion),
      [HEADERS.challenge]: challenge,
    },
    body: options.send ?? body,
  });
};

const bypass = (body: string, token = "dev-token-for-tests") =>
  new Request("https://proxy.test/api/food/estimate", {
    method: "POST",
    headers: { "content-type": "application/json", [HEADERS.devBypass]: token },
    body,
  });

/** Today's count at `key`, without changing it. */
const count = async (deps: TestDeps, key: string) => {
  const n = await deps.memory.incrementDaily(key, 0);
  await deps.memory.decrementDaily(key);
  return n - 1;
};

describe("an estimate from the genuine app with a subscription", () => {
  test("described: 200 with the estimate's JSON, and nothing else", async () => {
    const deps = await registeredDeps();
    const response = await handleFoodEstimate(await signed(deps, described({ subscription: await proof() }), 1), deps);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const text = await response.text();
    expect(JSON.parse(text)).toEqual(sampleEstimate());
    expect(text).not.toContain(FOOD_THINKING_TEXT);
    expect(deps.logs.at(-1)).toMatchObject({
      route: "food.estimate",
      status: 200,
      kind: "described",
      subscription: "verified",
      subEnv: "sandbox",
    });
    expect(await count(deps, `food-described:${DAY}:${SUB}`)).toBe(1);
    expect(await count(deps, `food-photo:${DAY}:${SUB}`)).toBe(0);
  });

  test("the request to Anthropic: Opus 5.5, cached instructions, the locale after them, low effort, the JSON format", async () => {
    const deps = await registeredDeps();
    const body = photographed({ text: "I ate half", locale: "en_GB", subscription: await proof() });
    expect((await handleFoodEstimate(await signed(deps, body, 1), deps)).status).toBe(200);
    const { params, signal } = deps.foodFake.calls[0]!;
    expect(params.model).toBe(FOOD_MODEL);
    expect(params.model).toBe("claude-opus-5-5");
    expect(params.system).toEqual([
      { type: "text", text: FOOD_ESTIMATE, cache_control: { type: "ephemeral" } },
      { type: "text", text: foodLocaleNote("en-GB") },
    ]);
    expect(params.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", media_type: "image/jpeg", data: photo() } },
          { type: "text", text: "I ate half" },
        ],
      },
    ]);
    expect(params.output_config?.effort).toBe("low");
    expect(params.output_config?.format?.type).toBe("json_schema");
    // Nothing that identifies the device or the person goes to Anthropic.
    expect(params.metadata).toBeUndefined();
    expect(JSON.stringify(params)).not.toContain(device.keyId);
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  test("a 2 MB photo, signed over the whole body, goes through", async () => {
    const deps = await registeredDeps();
    const body = JSON.stringify({ photo: photo(PHOTO_MAX_BYTES), locale: "en-US", requestId: randomUUID(), subscription: await proof() });
    const response = await handleFoodEstimate(await signed(deps, body, 1), deps);
    expect(response.status).toBe(200);
    expect(deps.logs.at(-1)).toMatchObject({ kind: "photo" });
  });

  test("the photo is inside the signed body: swapping it after signing fails attestation", async () => {
    const deps = await registeredDeps();
    const sent = await proof();
    const request = await signed(deps, photographed({ subscription: sent }), 1, {
      send: JSON.stringify({ photo: photo(128), locale: "en-US", subscription: sent }),
    });
    const response = await handleFoodEstimate(request, deps);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: { code: "attestation_failed" } });
    expect(deps.foodFake.calls).toHaveLength(0);
  });

  test("a notFood reply is an answer: 200, and it counts", async () => {
    const food = new FakeFoodModel({ estimate: { items: [], notFood: true } });
    const deps = await registeredDeps({ food });
    const response = await handleFoodEstimate(await signed(deps, photographed({ subscription: await proof() }), 1), deps);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ items: [], notFood: true });
    expect(await count(deps, `food-photo:${DAY}:${SUB}`)).toBe(1);
  });
});

describe("the subscription is always required", () => {
  test("none sent: 402 not_subscribed, with COACH_REQUIRE_SUBSCRIPTION unset, and Anthropic is never called", async () => {
    const deps = await registeredDeps();
    expect(deps.config.requireSubscription).toBe(false);
    const response = await handleFoodEstimate(await signed(deps, described(), 1), deps);
    expect(response.status).toBe(402);
    expect(await response.json()).toEqual({ error: { code: "not_subscribed" } });
    expect(deps.logs.at(-1)).toMatchObject({ code: "not_subscribed", subscription: "none" });
    expect(deps.foodFake.calls).toHaveLength(0);
  });

  test("an expired one: 402 not_subscribed", async () => {
    const deps = await registeredDeps();
    const expired = { store: "app_store" as const, signedTransaction: await store.transaction({ expiresDate: TEST_NOW.getTime() - 1000 }) };
    const response = await handleFoodEstimate(await signed(deps, described({ subscription: expired }), 1), deps);
    expect(response.status).toBe(402);
    expect(deps.logs.at(-1)).toMatchObject({ subscription: "expired" });
  });

  test("a sixth device on one subscription: 403 device_limit", async () => {
    const deps = await registeredDeps();
    for (let i = 1; i <= MAX_KEYS_PER_SUBSCRIPTION; i++) {
      await deps.memory.bindSubscriptionKey(SUB, `other-${i}`, TEST_NOW.getTime(), MAX_KEYS_PER_SUBSCRIPTION, SUBSCRIPTION_KEY_IDLE_MS);
    }
    const response = await handleFoodEstimate(await signed(deps, described({ subscription: await proof() }), 1), deps);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: { code: "device_limit" } });
  });
});

describe("limits: 5 photos and 15 described a day, per subscription", () => {
  test("the sixth photo is rate_limited (scope photo) until UTC midnight; described still works", async () => {
    const deps = await registeredDeps();
    const sent = await proof();
    let counter = 0;
    for (let i = 0; i < 5; i++) {
      expect((await handleFoodEstimate(await signed(deps, photographed({ subscription: sent }), ++counter), deps)).status).toBe(200);
    }
    const limited = await handleFoodEstimate(await signed(deps, photographed({ subscription: sent }), ++counter), deps);
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe(String(12 * 3600)); // TEST_NOW is 12:00 UTC
    expect(await limited.json()).toEqual({ error: { code: "rate_limited", retryAfter: 12 * 3600, scope: "photo" } });
    expect(deps.foodFake.calls).toHaveLength(5);
    // A refused request doesn't stay counted.
    expect(await count(deps, `food-photo:${DAY}:${SUB}`)).toBe(5);

    expect((await handleFoodEstimate(await signed(deps, described({ subscription: sent }), counter + 1), deps)).status).toBe(200);
  });

  test("the sixteenth described estimate is rate_limited (scope described); photos still work", async () => {
    const deps = await registeredDeps();
    const sent = await proof();
    let counter = 0;
    for (let i = 0; i < 15; i++) {
      expect((await handleFoodEstimate(await signed(deps, described({ subscription: sent }), ++counter), deps)).status).toBe(200);
    }
    const limited = await handleFoodEstimate(await signed(deps, described({ subscription: sent }), ++counter), deps);
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ error: { code: "rate_limited", retryAfter: 12 * 3600, scope: "described" } });
    expect((await handleFoodEstimate(await signed(deps, photographed({ subscription: sent }), counter + 1), deps)).status).toBe(200);
  });

  test("counted per subscription: a second device on it shares the same allowance", async () => {
    const deps = await registeredDeps({ both: true, env: { FOOD_PHOTO_DAILY_LIMIT: "2" } });
    const sent = await proof();
    expect((await handleFoodEstimate(await signed(deps, photographed({ subscription: sent }), 1), deps)).status).toBe(200);
    const other = { fixture: secondDevice };
    expect((await handleFoodEstimate(await signed(deps, photographed({ subscription: sent }), 1, other), deps)).status).toBe(200);
    expect((await handleFoodEstimate(await signed(deps, photographed({ subscription: sent }), 2, other), deps)).status).toBe(429);
  });

  test("apart from the coach: estimates don't use the 15 chat messages, nor chat the estimates", async () => {
    const deps = await registeredDeps({ env: { COACH_CHAT_DAILY_LIMIT: "1", FOOD_DESCRIBED_DAILY_LIMIT: "1" } });
    const sent = await proof();
    expect((await handleFoodEstimate(await signed(deps, described({ subscription: sent }), 1), deps)).status).toBe(200);
    const chat = await handleReply(await signed(deps, chatBody({ subscription: sent }), 2, { path: "/api/coach/reply" }), deps);
    expect(chat.status).toBe(200);
    await chat.text();
    expect((await handleFoodEstimate(await signed(deps, described({ subscription: sent }), 3), deps)).status).toBe(429);
  });

  test("defaults are 5 and 15, and each can be set", () => {
    const config = readConfig({});
    expect(config.foodPhotoDailyLimit).toBe(5);
    expect(config.foodDescribedDailyLimit).toBe(15);
    const set = readConfig({ FOOD_PHOTO_DAILY_LIMIT: "3", FOOD_DESCRIBED_DAILY_LIMIT: "30" });
    expect([set.foodPhotoDailyLimit, set.foodDescribedDailyLimit]).toEqual([3, 30]);
    expect(() => readConfig({ FOOD_PHOTO_DAILY_LIMIT: "0" })).toThrow();
  });

  test("estimates count towards the global daily count: an alert for subscribers, a refusal without one", async () => {
    const config = testConfig({ COACH_GLOBAL_DAILY_LIMIT: "1" });
    const memory = new MemoryStore(() => TEST_NOW.getTime());
    const subscriber = () => ({ subject: "key-a", kind: "described" as const, subscriptionId: SUB, requestId: randomUUID() });
    expect(await checkFoodLimits(memory, subscriber(), config, TEST_NOW)).toMatchObject({ ok: true, globalAlert: false });
    expect(await checkFoodLimits(memory, subscriber(), config, TEST_NOW)).toMatchObject({ ok: true, globalAlert: true });
    const bypassed = { subject: "dev-bypass", kind: "described" as const, subscriptionId: null, requestId: randomUUID() };
    expect(await checkFoodLimits(memory, bypassed, config, TEST_NOW)).toEqual({ ok: false, scope: "global", retryAfter: 12 * 3600 });
  });
});

describe("a retry with the same requestId isn't counted twice", () => {
  /** What the food estimates logged for their requestId (or their error code), in order. */
  const retries = (deps: TestDeps) =>
    deps.logs.filter((entry) => entry.route === "food.estimate").map((entry) => entry.retry ?? entry.code);

  /** Sends each body from `device`, signed in turn after `from` earlier assertions, and returns the statuses. */
  const send = async (deps: TestDeps, bodies: string[], from = 0) => {
    const statuses: number[] = [];
    for (const [i, body] of bodies.entries()) statuses.push((await handleFoodEstimate(await signed(deps, body, from + i + 1), deps)).status);
    return statuses;
  };

  test("the same id twice: both answered, counted once, the retry logged as free", async () => {
    const deps = await registeredDeps();
    const body = described({ requestId: randomUUID(), subscription: await proof() });
    expect(await send(deps, [body, body])).toEqual([200, 200]);
    expect(deps.foodFake.calls).toHaveLength(2);
    expect(await count(deps, `food-described:${DAY}:${SUB}`)).toBe(1);
    expect(await count(deps, `food-retry-described:${DAY}:${SUB}`)).toBe(1);
    // Still a real call to Anthropic: the global count goes up both times.
    expect(await count(deps, `global:${DAY}`)).toBe(2);
    expect(retries(deps)).toEqual(["new", "free"]);
  });

  test("a retry when the day's limit is now used up is still answered: it was already paid for", async () => {
    const deps = await registeredDeps();
    const sent = await proof();
    const first = photographed({ requestId: randomUUID(), subscription: sent });
    const others = Array.from({ length: 4 }, () => photographed({ subscription: sent }));
    expect(await send(deps, [first, ...others])).toEqual([200, 200, 200, 200, 200]);
    expect(await count(deps, `food-photo:${DAY}:${SUB}`)).toBe(5);
    // A new photo is refused; the first one again isn't.
    expect(await send(deps, [photographed({ subscription: sent }), first], 5)).toEqual([429, 200]);
    expect(await count(deps, `food-photo:${DAY}:${SUB}`)).toBe(5);
  });

  test("the id is upper or lower case alike", async () => {
    const deps = await registeredDeps();
    const sent = await proof();
    const id = randomUUID();
    await send(deps, [described({ requestId: id, subscription: sent }), described({ requestId: id.toUpperCase(), subscription: sent })]);
    expect(await count(deps, `food-described:${DAY}:${SUB}`)).toBe(1);
  });

  test(`one id: ${FOOD_FREE_RETRIES_PER_REQUEST_ID} free retries, then each counts, and is refused once the limit is used up`, async () => {
    const deps = await registeredDeps({ env: { FOOD_DESCRIBED_DAILY_LIMIT: "2" } });
    const body = described({ requestId: randomUUID(), subscription: await proof() });
    // 1 counted, 2 free, the 4th counted (2 of 2), the 5th refused.
    expect(await send(deps, Array.from({ length: 5 }, () => body))).toEqual([200, 200, 200, 200, 429]);
    expect(await count(deps, `food-described:${DAY}:${SUB}`)).toBe(2);
    expect(retries(deps)).toEqual(["new", "free", "free", "counted", "rate_limited"]);
  });

  test(`many ids: ${FOOD_FREE_RETRIES_DAILY} free retries a day per kind, then retries count, so reuse can't stretch the limit further`, async () => {
    const deps = await registeredDeps();
    const sent = await proof();
    const meals = Array.from({ length: 3 }, () => described({ subscription: sent }));
    expect(await send(deps, [...meals, ...meals])).toEqual([200, 200, 200, 200, 200, 200]);
    expect(retries(deps)).toEqual(["new", "new", "new", "free", "free", "counted"]);
    expect(await count(deps, `food-described:${DAY}:${SUB}`)).toBe(4);
    // Photos have their own free retries.
    const photoMeal = photographed({ subscription: sent });
    expect(await send(deps, [photoMeal, photoMeal], 6)).toEqual([200, 200]);
    expect(deps.logs.at(-1)?.retry).toBe("free");
  });

  test("per subscription, not per device: a retry from a second device on it is free too", async () => {
    const deps = await registeredDeps({ both: true });
    const body = described({ requestId: randomUUID(), subscription: await proof() });
    expect((await handleFoodEstimate(await signed(deps, body, 1), deps)).status).toBe(200);
    expect((await handleFoodEstimate(await signed(deps, body, 1, { fixture: secondDevice }), deps)).status).toBe(200);
    expect(await count(deps, `food-described:${DAY}:${SUB}`)).toBe(1);
  });

  test("a photo's id doesn't give a described estimate a free retry", async () => {
    const deps = await registeredDeps();
    const sent = await proof();
    const id = randomUUID();
    await send(deps, [photographed({ requestId: id, subscription: sent }), described({ requestId: id, subscription: sent })]);
    expect(retries(deps)).toEqual(["new", "new"]);
  });

  test("a failed first attempt leaves nothing counted, so its retry counts as the first", async () => {
    const deps = await registeredDeps({ food: new FakeFoodModel({ fail: httpError(529, "overloaded_error") }) });
    const body = described({ requestId: randomUUID(), subscription: await proof() });
    expect(await send(deps, [body])).toEqual([503]);
    expect(await count(deps, `food-described:${DAY}:${SUB}`)).toBe(0);
    deps.foodFake.script = { estimate: sampleEstimate() };
    expect(await send(deps, [body, body], 1)).toEqual([200, 200]);
    expect(await count(deps, `food-described:${DAY}:${SUB}`)).toBe(1);
    expect(retries(deps)).toEqual(["new", "new", "free"]);
  });

  test("a refused first attempt (over the limit) isn't marked as counted either", async () => {
    const deps = await registeredDeps({ env: { FOOD_DESCRIBED_DAILY_LIMIT: "1" } });
    const sent = await proof();
    const body = described({ requestId: randomUUID(), subscription: sent });
    // Uses the one, then the new meal is refused, and stays refused on retry.
    expect(await send(deps, [described({ subscription: sent }), body, body])).toEqual([200, 429, 429]);
    expect(retries(deps)).toEqual(["new", "rate_limited", "rate_limited"]);
  });

  test("a failed free retry gives back the free retry, and the id stays counted", async () => {
    const deps = await registeredDeps();
    const body = described({ requestId: randomUUID(), subscription: await proof() });
    expect(await send(deps, [body])).toEqual([200]);
    deps.foodFake.script = { text: "", stopReason: "refusal" };
    expect(await send(deps, [body], 1)).toEqual([422]);
    expect(await count(deps, `food-retry-described:${DAY}:${SUB}`)).toBe(0);
    deps.foodFake.script = { estimate: sampleEstimate() };
    expect(await send(deps, [body], 2)).toEqual([200]);
    expect(deps.logs.at(-1)?.retry).toBe("free");
    expect(await count(deps, `food-described:${DAY}:${SUB}`)).toBe(1);
  });

  test.each([
    ["missing", undefined],
    ["not a UUID", "pending-1"],
    ["not a string", 7],
  ])("an id that's %s: 400 bad_request, nothing counted or sent", async (_name, requestId) => {
    const deps = await registeredDeps();
    const fields = JSON.parse(described({ subscription: await proof() })) as Record<string, unknown>;
    if (requestId === undefined) delete fields.requestId;
    else fields.requestId = requestId;
    const response = await handleFoodEstimate(await signed(deps, JSON.stringify(fields), 1), deps);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code: "bad_request" } });
    expect(deps.foodFake.calls).toHaveLength(0);
    expect(await count(deps, `food-described:${DAY}:${SUB}`)).toBe(0);
  });
});

describe("checkFoodLimits and the requestId's counter", () => {
  const config = testConfig();
  const request = (requestId: string) => ({ subject: "key-a", kind: "described" as const, subscriptionId: SUB, requestId });

  test(`remembered until ${FOOD_REQUEST_ID_GRACE_SECONDS / 3600} h after the UTC day ends, never longer however often it's reused`, async () => {
    const clock = { now: new Date("2026-11-02T23:50:00Z") };
    const memory = new MemoryStore(() => clock.now.getTime());
    const id = randomUUID();
    expect(await checkFoodLimits(memory, request(id), config, clock.now)).toMatchObject({ ok: true, retry: "new" });
    // Just after midnight it's still free (from the new day's free retries).
    clock.now = new Date("2026-11-03T00:30:00Z");
    expect(await checkFoodLimits(memory, request(id), config, clock.now)).toMatchObject({ ok: true, retry: "free" });
    // The reuse didn't move the expiry: an hour after midnight it's gone.
    clock.now = new Date("2026-11-03T01:00:00Z");
    expect(await checkFoodLimits(memory, request(id), config, clock.now)).toMatchObject({ ok: true, retry: "new" });
  });

  test("the counted keys include the id's, so a refund unmarks it", async () => {
    const memory = new MemoryStore(() => TEST_NOW.getTime());
    const id = randomUUID();
    const first = await checkFoodLimits(memory, request(id), config, TEST_NOW);
    if (!first.ok) throw new Error("expected ok");
    expect(first.counted).toContain(`food-id:described:${SUB}:${id}`);
    await refundCounts(memory, first.counted);
    expect(await checkFoodLimits(memory, request(id), config, TEST_NOW)).toMatchObject({ ok: true, retry: "new" });
  });

  test("a retry while the first attempt is still running is free; if the first then fails, the id isn't left counted twice", async () => {
    const memory = new MemoryStore(() => TEST_NOW.getTime());
    const id = randomUUID();
    const first = await checkFoodLimits(memory, request(id), config, TEST_NOW);
    const retry = await checkFoodLimits(memory, request(id), config, TEST_NOW);
    expect(retry).toMatchObject({ ok: true, retry: "free" });
    if (!first.ok) throw new Error("expected ok");
    await refundCounts(memory, first.counted);
    const own = await memory.incrementDaily(`food-described:${DAY}:${SUB}`, 0);
    expect(own - 1).toBe(0);
  });
});

describe("a failed estimate doesn't count", () => {
  const failing = async (script: FoodScript) => {
    const deps = await registeredDeps({ food: new FakeFoodModel(script) });
    const response = await handleFoodEstimate(await signed(deps, described({ subscription: await proof() }), 1), deps);
    return { deps, response, body: (await response.json()) as unknown };
  };

  test.each([
    ["529 overloaded", httpError(529, "overloaded_error"), 503, "upstream_unavailable"],
    ["429 rate limited", httpError(429, "rate_limit_error"), 503, "upstream_unavailable"],
    ["a dropped connection", new Anthropic.APIConnectionError({ message: "reset" }), 503, "upstream_unavailable"],
    ["a 400 from a request we built", httpError(400, "invalid_request_error"), 500, "server_error"],
  ] as const)("Anthropic failing (%s): %i %s, given back", async (_name, error, status, code) => {
    const { deps, response, body } = await failing({ fail: error });
    expect(response.status).toBe(status);
    expect(body).toEqual({ error: { code } });
    expect(await count(deps, `food-described:${DAY}:${SUB}`)).toBe(0);
    expect(await count(deps, `global:${DAY}`)).toBe(0);
    expect(deps.logs.at(-1)).toMatchObject({ code, refunded: true });
    expect(deps.logs.at(-1)?.upstreamError).toBeDefined();
    expect(JSON.stringify(deps.logs.at(-1))).not.toContain("upstream says no");
  });

  test("a refusal: 422 refusal, given back (no estimate came back)", async () => {
    const { deps, response, body } = await failing({ text: "", stopReason: "refusal" });
    expect(response.status).toBe(422);
    expect(body).toEqual({ error: { code: "refusal" } });
    expect(await count(deps, `food-described:${DAY}:${SUB}`)).toBe(0);
    expect(deps.logs.at(-1)).toMatchObject({ code: "refusal", stopReason: "refusal", refunded: true });
  });

  test.each([
    ["JSON that doesn't parse", { text: "{not json" }],
    ["JSON outside the schema", { text: JSON.stringify({ items: [{ name: "Bagel" }], notFood: false }) }],
    ["notFood with items", { estimate: { items: sampleEstimate().items, notFood: true } }],
    ["a negative number", { estimate: { items: [{ ...sampleEstimate().items[0]!, kcal: -5 }], notFood: false } }],
    ["cut off at max_tokens", { text: "{", stopReason: "max_tokens" as const }],
  ])("an unusable reply (%s): 500 server_error, given back", async (_name, script) => {
    const { deps, response, body } = await failing(script);
    expect(response.status).toBe(500);
    expect(body).toEqual({ error: { code: "server_error" } });
    expect(await count(deps, `food-described:${DAY}:${SUB}`)).toBe(0);
    expect(deps.logs.at(-1)).toMatchObject({ code: "server_error", reason: "invalid_reply", refunded: true });
  });

  test("the Anthropic client failing to start (no API key): server_error, given back", async () => {
    const deps = await registeredDeps();
    deps.food = () => {
      throw new Error("ANTHROPIC_API_KEY is not set");
    };
    const response = await handleFoodEstimate(await signed(deps, described({ subscription: await proof() }), 1), deps);
    expect(response.status).toBe(500);
    expect(await count(deps, `food-described:${DAY}:${SUB}`)).toBe(0);
  });

  test("a failed refund doesn't change the answer, and is logged as not given back", async () => {
    const deps = await registeredDeps({ food: new FakeFoodModel({ fail: httpError(529, "overloaded_error") }) });
    deps.memory.decrementDaily = () => Promise.reject(new Error("redis down"));
    const response = await handleFoodEstimate(await signed(deps, described({ subscription: await proof() }), 1), deps);
    expect(response.status).toBe(503);
    expect(deps.logs.at(-1)).toMatchObject({ refunded: false });
  });

  test(`past the ${FOOD_DEADLINE_MS / 1000} s deadline: the call is aborted, upstream_unavailable, given back`, async () => {
    const deps = makeDeps({ food: new FakeFoodModel({ hang: true }) });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = handleFoodEstimate(bypass(described()), deps);
    await vi.waitFor(() => expect(deps.foodFake.calls).toHaveLength(1));
    await vi.advanceTimersByTimeAsync(FOOD_DEADLINE_MS);
    const response = await pending;
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: { code: "upstream_unavailable" } });
    expect(deps.foodFake.calls[0]?.signal?.aborted).toBe(true);
    expect(await count(deps, `food-described:${DAY}:key:dev-bypass`)).toBe(0);
    expect(FOOD_DEADLINE_MS).toBeLessThan(60_000); // vercel.json maxDuration
  });
});

describe("before Anthropic", () => {
  test("the kill switch: 503 coach_disabled, nothing read or sent", async () => {
    for (const value of ["false", "", "TRUE"]) {
      const deps = makeDeps({ env: { COACH_ENABLED: value } });
      const response = await handleFoodEstimate(bypass(described()), deps);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ error: { code: "coach_disabled" } });
      expect(deps.foodFake.calls).toHaveLength(0);
    }
  });

  test("no attestation: 401 attestation_failed", async () => {
    const deps = makeDeps();
    const response = await handleFoodEstimate(new Request("https://proxy.test/api/food/estimate", { method: "POST", body: described() }), deps);
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: { code: "attestation_failed" } });
  });

  test("a malformed body: 400 bad_request, with why in the log only", async () => {
    const deps = makeDeps();
    const response = await handleFoodEstimate(bypass(JSON.stringify({ text: "a bagel" })), deps);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { code: "bad_request" } });
    expect(deps.logs.at(-1)).toMatchObject({ code: "bad_request", reason: "schema" });
  });

  test("a body over 3 MB: 400 bad_request, before attestation", async () => {
    const deps = makeDeps();
    const response = await handleFoodEstimate(bypass("x".repeat(FOOD_MAX_BODY_BYTES + 1)), deps);
    expect(response.status).toBe(400);
    expect(deps.logs.at(-1)).toMatchObject({ reason: "too_large" });
  });

  test("a store failure: 500 server_error", async () => {
    const deps = makeDeps();
    deps.store = () => {
      throw new Error("redis down");
    };
    const response = await handleFoodEstimate(bypass(described()), deps);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: { code: "server_error" } });
  });
});

describe("the dev bypass (Simulator, never production)", () => {
  test("works in Preview without a subscription, counted under dev-bypass", async () => {
    const deps = makeDeps();
    const response = await handleFoodEstimate(bypass(photographed()), deps);
    expect(response.status).toBe(200);
    expect(deps.logs.at(-1)).toMatchObject({ key: "dev-bypass", subscription: "bypass", kind: "photo" });
    expect(await count(deps, `food-photo:${DAY}:key:dev-bypass`)).toBe(1);
  });

  test("is refused in production, even with the configured token", async () => {
    const envs: Record<string, string>[] = [{ VERCEL_ENV: "production" }, { APP_ATTEST_ENV: "production" }];
    for (const env of envs) {
      const deps = makeDeps({ env });
      const response = await handleFoodEstimate(bypass(described()), deps);
      expect(response.status).toBe(401);
      expect(deps.foodFake.calls).toHaveLength(0);
    }
  });
});

describe("logs are metadata only", () => {
  test("no meal text, photo, estimate, thinking, key id or transaction", async () => {
    const deps = await registeredDeps();
    const sent = await proof();
    const secretText = "SECRET-MEAL-TEXT-77";
    const secretPhoto = Buffer.concat([jpegBytes(16), Buffer.from("SECRET-PHOTO-BYTES-00")]).toString("base64");
    const requestId = randomUUID();
    const body = JSON.stringify({ photo: secretPhoto, text: secretText, locale: "en-US", requestId, subscription: sent });
    await handleFoodEstimate(await signed(deps, body, 1), deps);
    const entry = deps.logs.at(-1)!;
    const line = JSON.stringify(entry);
    for (const leaked of [requestId, secretText, secretPhoto, "Scrambled eggs", "2 large", FOOD_THINKING_TEXT, device.keyId, sent.signedTransaction, "2000000999000001"]) {
      expect(line).not.toContain(leaked);
    }
    expect(entry).toMatchObject({
      route: "food.estimate",
      status: 200,
      kind: "photo",
      model: "claude-opus-5-5",
      stopReason: "end_turn",
      inputTokens: 1500,
      outputTokens: 200,
      cacheReadTokens: 1060,
    });
    expect(entry.key).toMatch(/^[0-9a-f]{12}$/);
    expect(entry.upstreamMs).toBeGreaterThanOrEqual(0);
    expect(entry.preStreamMs).toBeGreaterThanOrEqual(0);
  });
});
