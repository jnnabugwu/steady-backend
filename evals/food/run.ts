import { createHash } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { Eval } from "braintrust";
import { estimateFood, FOOD_EFFORT, totalsOf, type FoodEstimateResult } from "../../src/food/estimate.js";
import { FOOD_ESTIMATE, foodLocaleNote } from "../../src/food/instructions.js";
import { UPSTREAM_CLIENT_OPTIONS } from "../../src/upstream.js";
import { loadCases, readImage, SETS, type CaseSet, type FoodCase } from "./cases.js";
import { scoreCase } from "./scoring.js";

/**
 * Runs the food eval as one Braintrust experiment per model, so the three
 * can be compared side by side (steady#197). It spends money: run it by
 * hand, never in CI.
 *
 *   set -a; source .env.eval; set +a        # ANTHROPIC_API_KEY, BRAINTRUST_API_KEY
 *   npm run eval:food:images                 # once
 *   npm run eval:food -- --models haiku --sets describe --limit 5   # a pilot
 *   npm run eval:food                        # everything, all three models
 *
 * Flags: --models opus,sonnet,haiku  --sets describe,photo,packaged,guardrail
 *        --trials N (default 1)  --limit N (per set)  --local (don't send to Braintrust)
 */

export const MODELS = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
} as const;
type ModelKey = keyof typeof MODELS;

/** Dollars per million tokens: input, output, cache read, 5-minute cache write. */
const PRICES: Record<ModelKey, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
  opus: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  sonnet: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  haiku: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
};

const PROJECT = "Steady food estimates";

interface Args {
  models: ModelKey[];
  sets: CaseSet[];
  trials: number;
  limit: number | undefined;
  local: boolean;
}

function parseArgs(argv: string[]): Args {
  const value = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i === -1 ? undefined : argv[i + 1];
  };
  const list = <T extends string>(flag: string, allowed: readonly T[]): T[] => {
    const raw = value(flag);
    if (raw === undefined) return [...allowed];
    const picked = raw.split(",").map((s) => s.trim()) as T[];
    for (const p of picked) if (!allowed.includes(p)) throw new Error(`${flag}: unknown ${p}`);
    return picked;
  };
  const limit = value("--limit");
  return {
    models: list("--models", Object.keys(MODELS) as ModelKey[]),
    sets: list("--sets", SETS),
    trials: Number(value("--trials") ?? "1"),
    limit: limit === undefined ? undefined : Number(limit),
    local: argv.includes("--local"),
  };
}

function costOf(model: ModelKey, result: FoodEstimateResult): number {
  const p = PRICES[model];
  const u = result.usage;
  return (
    (u.inputTokens * p.input + u.outputTokens * p.output + u.cacheReadTokens * p.cacheRead + u.cacheWriteTokens * p.cacheWrite) /
    1_000_000
  );
}

/**
 * The locale every case is sent with, as the app sends its own: the cases
 * and their reference values are American (USDA, US products).
 */
const LOCALE = "en-US";

/** Ties an experiment to the exact instructions it measured, the locale block included. */
const instructionsHash = createHash("sha256").update(FOOD_ESTIMATE).update(foodLocaleNote(LOCALE)).digest("hex").slice(0, 12);

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const cases = args.sets.flatMap((set) => {
    const ofSet = loadCases([set]);
    return args.limit === undefined ? ofSet : ofSet.slice(0, args.limit);
  });
  // Fail before spending anything if a photo is missing.
  for (const c of cases) readImage(c);

  const client = new Anthropic(UPSTREAM_CLIENT_OPTIONS);
  const date = new Date().toISOString().slice(0, 10);

  for (const model of args.models) {
    const run = await Eval<FoodCase, FoodEstimateResult & { costUsd: number }, unknown>(
      PROJECT,
      {
        experimentName: `${model} ${date} ${instructionsHash}`,
        description: `Food estimates on ${MODELS[model]}, effort ${FOOD_EFFORT}, sets ${args.sets.join(", ")}`,
        metadata: { model: MODELS[model], effort: FOOD_EFFORT, instructionsHash, sets: args.sets },
        data: () =>
          cases.map((c) => ({
            input: c,
            expected: c.reference ?? c.expect,
            metadata: { set: c.set },
            tags: c.portion === undefined ? [c.set] : [c.set, `${c.portion} portion`],
          })),
        task: async (c) => {
          const image = readImage(c);
          const result = await estimateFood(
            client,
            {
              ...(c.text === undefined ? {} : { text: c.text }),
              ...(image === undefined ? {} : { image: { mediaType: "image/jpeg", data: image } }),
              locale: LOCALE,
            },
            MODELS[model],
          );
          return { ...result, costUsd: costOf(model, result) };
        },
        scores: [({ input, output }) => scoreCase(input, output)],
        trialCount: args.trials,
        maxConcurrency: 4,
      },
      { noSendLogs: args.local },
    );
    printCases(run.results);
  }
}

type Results = Awaited<ReturnType<typeof Eval<FoodCase, FoodEstimateResult & { costUsd: number }, unknown>>>["results"];

/** One block per case: what came back, the reference, what missed. Then the run's cost. */
function printCases(results: Results): void {
  let cost = 0;
  const lines: string[] = [];
  for (const r of results) {
    const c = r.input;
    if (r.error !== undefined && r.error !== null) {
      lines.push(`${c.id}  ERROR ${r.error instanceof Error ? r.error.message : JSON.stringify(r.error)}`);
      continue;
    }
    cost += r.output.costUsd;
    const output = r.output;
    const got = output.status !== "ok" ? output.status : output.estimate.notFood ? "notFood" : fmt(totalsOf(output.estimate));
    const missed = Object.entries(r.scores)
      .filter(([, v]) => v === 0)
      .map(([k]) => k);
    lines.push(`${c.id}`, `  got  ${got}`);
    if (c.reference !== undefined) lines.push(`  ref  ${fmt(c.reference)}`);
    if (missed.length > 0) lines.push(`  miss ${missed.join(", ")}`);
  }
  lines.push("", `${results.length} cases, about $${cost.toFixed(4)}`, "");
  process.stdout.write(`\n${lines.join("\n")}\n`);
}

function fmt(n: { kcal: number; proteinG: number; carbsG: number; fatG: number }): string {
  const r = (x: number) => Math.round(x);
  return `${r(n.kcal)} kcal, P ${r(n.proteinG)} g, C ${r(n.carbsG)} g, F ${r(n.fatG)} g`;
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
