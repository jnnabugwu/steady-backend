import { readConfig, type Config } from "../../src/config.js";
import { appStoreVerifier, type Deps } from "../../src/deps.js";
import type { Pusher } from "../../src/groups/apns.js";
import type { GroupsDb } from "../../src/groups/db.js";
import type { ReportNotifier } from "../../src/groups/reports.js";
import type { SubscriptionStatusSource } from "../../src/subscription/subscription.js";
import type { LogEntry } from "../../src/log.js";
import { MemoryStore } from "../../src/store/memory.js";
import { FakeFoodModel } from "./fake-food.js";
import { FakeUpstream } from "./fake-upstream.js";

/**
 * The one clock every test runs on. Fixture certificates are dated from it
 * too: dating them from the real clock let them drift out of validity.
 */
export const TEST_NOW = new Date("2026-11-02T12:00:00Z");

/** Deps for a handler under test: in-memory store, scripted upstream, captured logs. */
export interface TestDeps extends Deps {
  memory: MemoryStore;
  fake: FakeUpstream;
  foodFake: FakeFoodModel;
  logs: LogEntry[];
  clock: { now: Date };
}

export function testConfig(env: Record<string, string> = {}): Config {
  return readConfig({
    COACH_ENABLED: "true",
    GROUPS_ENABLED: "true",
    GROUPS_INVITE_KEY: "invite-key-for-tests-not-a-real-one",
    CRON_SECRET: "cron-secret-for-tests",
    ANTHROPIC_API_KEY: "test-key-not-real",
    APP_ATTEST_ENV: "development",
    VERCEL_ENV: "preview",
    COACH_DEV_BYPASS_TOKEN: "dev-token-for-tests",
    ...env,
  });
}

export function makeDeps(
  options: {
    env?: Record<string, string>;
    upstream?: FakeUpstream;
    food?: FakeFoodModel;
    roots?: string[];
    /** Trusted App Store roots (a test CA's PEM). Without them no proof verifies. */
    storeRoots?: string[];
    /** The store's status API for the daily recheck. Default: none configured. */
    status?: SubscriptionStatusSource;
    now?: Date;
    /** A real Postgres (`test/helpers/postgres.ts`). Without it, touching the groups database fails the test. */
    groupsDb?: GroupsDb;
    /** Default: none, as in Production. */
    reportNotifier?: ReportNotifier;
    /** Default: none, as without a push key. */
    pusher?: Pusher;
  } = {},
): TestDeps {
  const config = testConfig(options.env);
  const subscriptions = appStoreVerifier(config, options.storeRoots ?? []);
  const clock = { now: options.now ?? TEST_NOW };
  const memory = new MemoryStore(() => clock.now.getTime());
  const fake = options.upstream ?? new FakeUpstream();
  const foodFake = options.food ?? new FakeFoodModel();
  const logs: LogEntry[] = [];
  let counter = 0;
  return {
    config,
    store: () => memory,
    upstream: () => fake,
    food: () => foodFake,
    subscriptions: () => subscriptions,
    subscriptionStatus: () => options.status ?? null,
    groupsDb: () => {
      if (options.groupsDb === undefined) throw new Error("this test has no groups database");
      return options.groupsDb;
    },
    ...(options.reportNotifier === undefined ? {} : { reportNotifier: options.reportNotifier }),
    pusher: () => options.pusher ?? null,
    appleRoots: options.roots ?? [],
    now: () => clock.now,
    randomBytes: (size) => {
      counter++;
      return new Uint8Array(size).fill(counter % 256);
    },
    log: (entry) => logs.push(entry),
    memory,
    fake,
    foodFake,
    logs,
    clock,
  };
}

export interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

/** Reads a whole SSE response into its events. */
export async function readSse(response: Response): Promise<SseEvent[]> {
  const text = await response.text();
  return text
    .split("\n\n")
    .filter((block) => block.trim() !== "")
    .map((block) => {
      const lines = block.split("\n");
      const event = lines.find((l) => l.startsWith("event: "))?.slice(7) ?? "";
      const data = lines.find((l) => l.startsWith("data: "))?.slice(6) ?? "{}";
      return { event, data: JSON.parse(data) as Record<string, unknown> };
    });
}

export const chatBody = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    kind: "chat",
    weekContext: "Days, oldest first (Mon Nov 2 is today and may not be finished):\nMon Nov 2: logged fully",
    turns: [{ role: "person", text: "How did I do this week?" }],
    ...overrides,
  });

export function bypassRequest(body: string, token = "dev-token-for-tests"): Request {
  return new Request("https://proxy.test/api/coach/reply", {
    method: "POST",
    headers: { "content-type": "application/json", "x-steady-dev-bypass": token },
    body,
  });
}
