import { readdirSync, readFileSync } from "node:fs";
import { afterEach, describe, expect, test, vi } from "vitest";
import * as api from "../api/groups/index.js";
import { SHARED_ENDPOINTS } from "../src/handlers/groups.js";

/** Vercel's routing itself isn't run here: these check our side of it. */
const vercel = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8")) as {
  functions: Record<string, unknown>;
  rewrites: { source: string; destination: string }[];
  crons: { path: string; schedule: string }[];
};
const functions = readdirSync(new URL("../api/", import.meta.url), { recursive: true, encoding: "utf8" })
  .filter((name) => name.endsWith(".ts"))
  .map((name) => `api/${name}`);

describe("api/groups", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  test("leaves room under the Hobby plan's 12 functions, and each has its time limit", () => {
    expect(functions.length).toBeLessThan(12);
    expect(Object.keys(vercel.functions).sort()).toEqual(functions.sort());
  });

  test("every shared path has a rewrite, none hides a file, and the clean-up runs once a day", () => {
    expect(vercel.rewrites).toEqual(Object.keys(SHARED_ENDPOINTS).map((source) => ({ source, destination: "/api/groups" })));
    for (const { source } of vercel.rewrites) expect(functions).not.toContain(`${source.slice(1)}.ts`);
    expect(vercel.crons).toEqual([{ path: "/api/groups/clean-up", schedule: expect.stringMatching(/^\d+ \d+ \* \* \*$/) as string }]);
    expect(SHARED_ENDPOINTS["/api/groups/clean-up"]?.GET?.route).toBe("groups.clean_up");
  });

  /** Which endpoint answered, by the line it logs with an unusable setting. */
  const answers = async (method: string, path: string) => {
    vi.stubEnv("APP_ATTEST_ENV", "nonsense");
    const printed = vi.spyOn(console, "log").mockImplementation(() => {});
    printed.mockClear();
    const handler = (api as Record<string, (request: Request) => Promise<Response>>)[method]!;
    const response = await handler(new Request(`https://proxy.test${path}`, { method }));
    const line = printed.mock.calls[0]?.[0] as string | undefined;
    return line === undefined ? response.status : (JSON.parse(line) as { route: string }).route;
  };

  test.each([
    ["GET", "/api/groups", "groups.list"],
    ["POST", "/api/groups", "groups.create"],
    ["PATCH", "/api/groups", "groups.change"],
    ["PUT", "/api/groups/stones", "groups.stones"],
    ["POST", "/api/groups/week", "groups.week"],
    ["GET", "/api/groups/waves?day=2026-11-02", "groups.waves"],
    ["POST", "/api/groups/waves", "groups.wave"],
    ["POST", "/api/groups/report", "groups.report"],
    ["POST", "/api/groups/left-seen", "groups.left_seen"],
    ["POST", "/api/groups/push", "groups.push"],
    ["GET", "/api/groups/clean-up", "groups.clean_up"],
    ["PUT", "/api/groups", 405],
    ["POST", "/api/groups/stones", 405],
    ["GET", "/api/groups/week", 405],
    ["POST", "/api/groups/clean-up", 405],
  ])("%s %s: %s", async (method, path, expected) => {
    expect(await answers(method, path)).toBe(expected);
  });
});
