import { afterEach, describe, expect, test, vi } from "vitest";
import { MEMBER_HEADERS } from "../src/groups/auth.js";
import { handleFoodEstimate } from "../src/handlers/food.js";
import { handleCreateMember, handleRenameMember } from "../src/handlers/groups.js";
import { handleReply } from "../src/handlers/reply.js";
import { FOOD_MAX_BODY_BYTES } from "../src/food/request.js";
import { MAX_BODY_BYTES } from "../src/coach/request.js";
import { bypassRequest, chatBody, makeDeps } from "./helpers/harness.js";

/**
 * What must stay as it is however the handlers share their code: the order
 * of the checks, the exact error bytes apps already read, and which endpoint
 * each file in api/ serves. Written before the code was shared (steady#439).
 */

const meal = JSON.stringify({ text: "two eggs", requestId: "5b0c2f0e-8f0e-4a53-9d43-1c1f6a3f1c11", locale: "en-US" });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe.each([
  { name: "coach", handle: handleReply, route: "coach.reply", good: chatBody(), max: MAX_BODY_BYTES },
  { name: "food", handle: handleFoodEstimate, route: "food.estimate", good: meal, max: FOOD_MAX_BODY_BYTES },
])("$name: the first check to fail is the answer", ({ handle, route, good, max }) => {
  const wrongToken = "not-the-token";
  const cases: [string, { env?: Record<string, string>; body: string; token?: string }, object][] = [
    ["the off switch, before anything", { env: { COACH_ENABLED: "" }, body: "x".repeat(max + 1), token: wrongToken }, { status: 503, code: "coach_disabled" }],
    ["the body's size, before who is asking", { body: "x".repeat(max + 1), token: wrongToken }, { status: 400, code: "bad_request", reason: "too_large" }],
    ["who is asking, before what the body says", { body: "{", token: wrongToken }, { status: 401, code: "attestation_failed", reason: "bypass_token" }],
    ["what the body says, before the limits", { body: "{" }, { status: 400, code: "bad_request", reason: "json", key: "dev-bypass" }],
  ];
  test.each(cases)("%s", async (_name, { env, body, token }, logged) => {
    const deps = makeDeps({ env: env ?? {} });
    // Counting this request would answer 500 instead.
    deps.memory.incrementDaily = () => Promise.reject(new Error("counted too early"));
    await handle(bypassRequest(body, token), deps);
    expect(deps.logs).toEqual([{ route, latencyMs: expect.any(Number) as number, ...logged }]);
  });

  test("a body that isn't UTF-8", async () => {
    const deps = makeDeps();
    const request = new Request("https://proxy.test/", {
      method: "POST",
      headers: { "x-steady-dev-bypass": "dev-token-for-tests" },
      body: new Uint8Array([0xff, 0xfe]),
    });
    expect((await handle(request, deps)).status).toBe(400);
    expect(deps.logs).toMatchObject([{ code: "bad_request", reason: "utf8" }]);
  });

  test("a good request is logged once", async () => {
    const deps = makeDeps();
    await (await handle(bypassRequest(good), deps)).text();
    expect(deps.logs).toMatchObject([{ route, status: 200, key: "dev-bypass" }]);
  });
});

describe("the exact errors apps read", () => {
  const answer = async (response: Response) => ({
    status: response.status,
    type: response.headers.get("content-type"),
    cache: response.headers.get("cache-control"),
    retry: response.headers.get("retry-after"),
    body: await response.text(),
  });

  test("the coach's are a stream of one event", async () => {
    const stream = { type: "text/event-stream; charset=utf-8", cache: "no-store, no-transform" };
    expect(await answer(await handleReply(bypassRequest("{"), makeDeps()))).toEqual({
      ...stream,
      status: 400,
      retry: null,
      body: 'event: error\ndata: {"code":"bad_request"}\n\n',
    });
    const deps = makeDeps({ env: { COACH_GLOBAL_DAILY_LIMIT: "1" } });
    await (await handleReply(bypassRequest(chatBody()), deps)).text();
    expect(await answer(await handleReply(bypassRequest(chatBody()), deps))).toEqual({
      ...stream,
      status: 429,
      retry: "43200",
      body: 'event: error\ndata: {"code":"rate_limited","retryAfter":43200,"scope":"global"}\n\n',
    });
  });

  test("food's are JSON", async () => {
    const json = { type: "application/json; charset=utf-8", cache: "no-store" };
    expect(await answer(await handleFoodEstimate(bypassRequest("{"), makeDeps()))).toEqual({
      ...json,
      status: 400,
      retry: null,
      body: '{"error":{"code":"bad_request"}}',
    });
    const deps = makeDeps({ env: { COACH_GLOBAL_DAILY_LIMIT: "1" } });
    await handleFoodEstimate(bypassRequest(meal), deps);
    const another = meal.replace("5b0c2f0e", "6b0c2f0e");
    expect(await answer(await handleFoodEstimate(bypassRequest(another), deps))).toEqual({
      ...json,
      status: 429,
      retry: "43200",
      body: '{"error":{"code":"rate_limited","retryAfter":43200,"scope":"global"}}',
    });
  });
});

describe("groups: who is asking comes before what the body says", () => {
  test("making a member checks App Attest first", async () => {
    const deps = makeDeps();
    expect((await handleCreateMember(bypassRequest("{", "not-the-token"), deps)).status).toBe(401);
    expect(deps.logs).toMatchObject([{ code: "attestation_failed", reason: "bypass_token" }]);
  });

  test("everything else checks the member's secret first", async () => {
    const deps = makeDeps();
    const request = new Request("https://proxy.test/", { method: "PATCH", headers: { [MEMBER_HEADERS.id]: "x", [MEMBER_HEADERS.secret]: "y" }, body: "{" });
    expect((await handleRenameMember(request, deps)).status).toBe(401);
    expect(deps.logs).toMatchObject([{ code: "member_auth_failed", reason: "bad_headers" }]);
  });
});

describe("api/: with an unusable setting, each endpoint still answers and logs", () => {
  const endpoints: [string, () => Promise<Record<string, unknown>>, string, string][] = [
    ["attest/challenge", () => import("../api/attest/challenge.js"), "GET", "attest.challenge"],
    ["attest/register", () => import("../api/attest/register.js"), "POST", "attest.register"],
    ["coach/reply", () => import("../api/coach/reply.js"), "POST", "coach.reply"],
    ["food/estimate", () => import("../api/food/estimate.js"), "POST", "food.estimate"],
    ["groups", () => import("../api/groups/index.js"), "GET", "groups.list"],
    ["groups", () => import("../api/groups/index.js"), "POST", "groups.create"],
    ["groups", () => import("../api/groups/index.js"), "PATCH", "groups.change"],
    ["groups/invite", () => import("../api/groups/invite.js"), "POST", "groups.invite"],
    ["groups/join", () => import("../api/groups/join.js"), "POST", "groups.join"],
    ["groups/leave", () => import("../api/groups/leave.js"), "POST", "groups.leave"],
    ["groups/remove", () => import("../api/groups/remove.js"), "POST", "groups.remove"],
    ["groups/members", () => import("../api/groups/members/index.js"), "POST", "groups.members.create"],
    ["groups/members/me", () => import("../api/groups/members/me.js"), "PATCH", "groups.me.update"],
    ["groups/members/me", () => import("../api/groups/members/me.js"), "DELETE", "groups.me.delete"],
  ];
  test.each(endpoints)("%s %# %s", async (_path, load, method, route) => {
    vi.stubEnv("APP_ATTEST_ENV", "nonsense");
    const printed = vi.spyOn(console, "log").mockImplementation(() => {});
    const handler = (await load())[method] as (request: Request) => Promise<Response>;
    const response = await handler(new Request("https://proxy.test/", { method }));
    expect(response.status).toBe(500);
    expect(await response.text()).toBe(
      route === "coach.reply" ? 'event: error\ndata: {"code":"server_error"}\n\n' : '{"error":{"code":"server_error"}}',
    );
    expect(printed.mock.calls).toEqual([[JSON.stringify({ route, status: 500, latencyMs: 0, code: "server_error", reason: "config" })]]);
  });
});
