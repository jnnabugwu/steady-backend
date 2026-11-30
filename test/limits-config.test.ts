import { describe, expect, test } from "vitest";
import { ConfigError, readConfig } from "../src/config.js";
import { checkLimits, refundCounts, utcDay, utcWeek } from "../src/rate-limit.js";
import { MemoryStore } from "../src/store/memory.js";
import { classifyUpstreamError } from "../src/upstream.js";
import Anthropic from "@anthropic-ai/sdk";
import { httpError, streamErrorEvent } from "./helpers/fake-upstream.js";
import { testConfig } from "./helpers/harness.js";

/** A request without a verified subscription, from attested device `subject`. */
const device = (store: MemoryStore, subject: string, config: ReturnType<typeof testConfig>, at: Date) =>
  checkLimits(store, { subject, kind: "chat", subscriptionId: null }, config, at);

describe("limits without a subscription (shadow mode, dev bypass)", () => {
  const now = new Date("2026-11-02T18:30:00Z");

  test("resets at the next UTC midnight", () => {
    expect(utcDay(now)).toEqual({ day: "2026-11-02", resetAt: Date.UTC(2026, 10, 3) / 1000 });
  });

  test("a device over its limit is refused with retryAfter, and doesn't use up the global allowance", async () => {
    const store = new MemoryStore(() => now.getTime());
    const config = testConfig({ COACH_DAILY_LIMIT: "2", COACH_GLOBAL_DAILY_LIMIT: "10" });
    expect(await device(store, "a", config, now)).toMatchObject({ ok: true });
    expect(await device(store, "a", config, now)).toMatchObject({ ok: true });
    expect(await device(store, "a", config, now)).toEqual({ ok: false, scope: "device", retryAfter: 5.5 * 3600 });
    expect(await store.incrementDaily("global:2026-11-02", 0)).toBe(3); // two counted, plus this one
  });

  test("the global backstop applies across devices", async () => {
    const store = new MemoryStore(() => now.getTime());
    const config = testConfig({ COACH_DAILY_LIMIT: "5", COACH_GLOBAL_DAILY_LIMIT: "2" });
    expect((await device(store, "a", config, now)).ok).toBe(true);
    expect((await device(store, "b", config, now)).ok).toBe(true);
    expect(await device(store, "c", config, now)).toMatchObject({ ok: false, scope: "global" });
  });

  test("counts start again the next UTC day", async () => {
    let clock = now.getTime();
    const store = new MemoryStore(() => clock);
    const config = testConfig({ COACH_DAILY_LIMIT: "1" });
    expect((await device(store, "a", config, new Date(clock))).ok).toBe(true);
    expect((await device(store, "a", config, new Date(clock))).ok).toBe(false);
    clock = Date.UTC(2026, 10, 3, 0, 0, 1);
    expect((await device(store, "a", config, new Date(clock))).ok).toBe(true);
  });
});

describe("limits for a subscriber", () => {
  // A Wednesday, 18:30 UTC.
  const now = new Date("2026-11-04T18:30:00Z");
  const SUB = "app_store:sandbox:2000000999000001";
  const request = (kind: "chat" | "weekly" | "summary", subject = "key-a") => ({ subject, kind, subscriptionId: SUB });

  test("the UTC week runs Monday to Monday", () => {
    expect(utcWeek(now)).toEqual({ week: "2026-11-02", resetAt: Date.UTC(2026, 10, 9) / 1000 });
    expect(utcWeek(new Date("2026-11-08T23:59:59Z")).week).toBe("2026-11-02"); // Sunday
    expect(utcWeek(new Date("2026-11-09T00:00:00Z")).week).toBe("2026-11-09"); // Monday
    expect(utcWeek(new Date("2027-01-01T12:00:00Z")).week).toBe("2026-12-28"); // across a year
  });

  test("15 chat replies a day per subscription, across devices; the 16th is rate_limited with scope chat", async () => {
    const store = new MemoryStore(() => now.getTime());
    const config = testConfig();
    for (let i = 0; i < 15; i++) {
      expect((await checkLimits(store, request("chat", i % 2 === 0 ? "phone" : "ipad"), config, now)).ok).toBe(true);
    }
    expect(await checkLimits(store, request("chat", "new-install"), config, now)).toEqual({
      ok: false,
      scope: "chat",
      retryAfter: 5.5 * 3600,
    });
  });

  test("the weekly check-in still works after the day's 15 chats, and has its own 40 a week", async () => {
    const store = new MemoryStore(() => now.getTime());
    const config = testConfig();
    for (let i = 0; i < 15; i++) await checkLimits(store, request("chat"), config, now);
    expect((await checkLimits(store, request("chat"), config, now)).ok).toBe(false);
    for (let i = 0; i < 40; i++) {
      expect((await checkLimits(store, request(i % 10 === 9 ? "summary" : "weekly"), config, now)).ok).toBe(true);
    }
    // Until Monday 00:00 UTC: 4 days and 5.5 hours.
    expect(await checkLimits(store, request("weekly"), config, now)).toEqual({
      ok: false,
      scope: "weekly",
      retryAfter: (4 * 24 + 5.5) * 3600,
    });
  });

  test("chat counts start again the next UTC day", async () => {
    let clock = now.getTime();
    const store = new MemoryStore(() => clock);
    const config = testConfig({ COACH_CHAT_DAILY_LIMIT: "1" });
    expect((await checkLimits(store, request("chat"), config, new Date(clock))).ok).toBe(true);
    expect((await checkLimits(store, request("chat"), config, new Date(clock))).ok).toBe(false);
    clock = Date.UTC(2026, 10, 5, 0, 0, 1);
    expect((await checkLimits(store, request("chat"), config, new Date(clock))).ok).toBe(true);
  });

  test("a refused request doesn't stay counted", async () => {
    const store = new MemoryStore(() => now.getTime());
    const config = testConfig({ COACH_CHAT_DAILY_LIMIT: "1" });
    await checkLimits(store, request("chat"), config, now);
    await checkLimits(store, request("chat"), config, now);
    await checkLimits(store, request("chat"), config, now);
    expect(await store.incrementDaily(`sub-chat:2026-11-04:${SUB}`, 0)).toBe(2); // one served, plus this probe
  });

  test("the global limit never refuses a subscriber: it raises an alert", async () => {
    const store = new MemoryStore(() => now.getTime());
    const config = testConfig({ COACH_GLOBAL_DAILY_LIMIT: "1" });
    expect(await checkLimits(store, request("chat"), config, now)).toMatchObject({ ok: true, globalAlert: false });
    expect(await checkLimits(store, request("chat"), config, now)).toMatchObject({ ok: true, globalAlert: true });
    // Without a subscription, the same global count refuses.
    expect(await device(store, "someone-else", config, now)).toMatchObject({ ok: false, scope: "global" });
  });

  test("refundCounts gives back what a request counted", async () => {
    const store = new MemoryStore(() => now.getTime());
    const config = testConfig({ COACH_CHAT_DAILY_LIMIT: "1" });
    const first = await checkLimits(store, request("chat"), config, now);
    if (!first.ok) throw new Error("expected ok");
    await refundCounts(store, first.counted);
    expect((await checkLimits(store, request("chat"), config, now)).ok).toBe(true);
  });

  test("a refund never takes a counter below zero or revives an expired one", async () => {
    let clock = now.getTime();
    const store = new MemoryStore(() => clock);
    await store.decrementDaily("never-counted");
    expect(await store.incrementDaily("never-counted", clock / 1000 + 60)).toBe(1);
    clock += 61_000;
    await store.decrementDaily("never-counted");
    expect(await store.incrementDaily("never-counted", clock / 1000 + 60)).toBe(1);
  });
});

describe("config", () => {
  test("defaults: coach off, production attestation, the Steady app id", () => {
    const config = readConfig({});
    expect(config).toMatchObject({
      coachEnabled: false,
      attestEnv: "production",
      appId: "UXZV3C926U.com.jmagic.steady",
      dailyLimit: 60,
      globalDailyLimit: 1000,
      chatDailyLimit: 15,
      weeklySessionLimit: 40,
      devBypassToken: undefined,
    });
  });

  test("only the exact string true turns the coach on", () => {
    expect(readConfig({ COACH_ENABLED: "true" }).coachEnabled).toBe(true);
    for (const value of ["True", "1", "yes", " true"]) expect(readConfig({ COACH_ENABLED: value }).coachEnabled).toBe(false);
  });

  test("reads Upstash's names first, then the Marketplace integration's", () => {
    expect(readConfig({ KV_REST_API_URL: "https://kv", KV_REST_API_TOKEN: "t" })).toMatchObject({ redisUrl: "https://kv", redisToken: "t" });
    expect(
      readConfig({ UPSTASH_REDIS_REST_URL: "https://up", UPSTASH_REDIS_REST_TOKEN: "u", KV_REST_API_URL: "https://kv" }),
    ).toMatchObject({ redisUrl: "https://up", redisToken: "u" });
  });

  test("rejects unusable values", () => {
    expect(() => readConfig({ APP_ATTEST_ENV: "staging" })).toThrow(ConfigError);
    expect(() => readConfig({ COACH_DAILY_LIMIT: "0" })).toThrow(ConfigError);
    expect(() => readConfig({ COACH_GLOBAL_DAILY_LIMIT: "ten" })).toThrow(ConfigError);
    expect(() => readConfig({ COACH_CHAT_DAILY_LIMIT: "0" })).toThrow(ConfigError);
    expect(() => readConfig({ COACH_WEEKLY_SESSION_LIMIT: "-1" })).toThrow(ConfigError);
    // Too large to be exact (or Infinity): the cap could never trip.
    expect(() => readConfig({ COACH_DAILY_LIMIT: "9007199254740993" })).toThrow(ConfigError);
    expect(() => readConfig({ COACH_GLOBAL_DAILY_LIMIT: "9".repeat(400) })).toThrow(ConfigError);
  });
});

describe("upstream errors", () => {
  test.each([
    [httpError(429, "rate_limit_error"), "upstream_unavailable"],
    [httpError(529, "overloaded_error"), "upstream_unavailable"],
    [httpError(503, "api_error"), "upstream_unavailable"],
    [streamErrorEvent("overloaded_error"), "upstream_unavailable"],
    [new Anthropic.APIConnectionError({ message: "x" }), "upstream_unavailable"],
    [httpError(400, "invalid_request_error"), "server_error"],
    [httpError(403, "permission_error"), "server_error"],
    [new Anthropic.APIUserAbortError(), "aborted"],
    [new TypeError("x"), "server_error"],
  ])("%s → %s", (error, expected) => {
    expect(classifyUpstreamError(error)).toBe(expected);
  });
});
