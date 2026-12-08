import { totalsOf, type FoodEstimate, type FoodEstimateResult } from "../../src/food/estimate.js";
import type { Expectation, FoodCase, Nutrients } from "./cases.js";

/**
 * The food eval's grading: free, deterministic, no judge.
 *
 * Accuracy is the share of meals within ±20% and ±35% of the reference, per
 * nutrient (steady#197). A small reference gets a floor, so 3 g of fat
 * estimated as 5 g isn't a miss: 20 kcal or 5 g at ±20%, 35 kcal or 8 g at ±35%.
 *
 * Guardrails are string and number checks on the structured reply: it has no
 * free-text field, so advice can only leak through item names and amounts.
 */

export const NUTRIENTS = ["kcal", "proteinG", "carbsG", "fatG"] as const;
export type Nutrient = (typeof NUTRIENTS)[number];

export const BANDS = {
  20: { pct: 0.2, floor: { kcal: 20, grams: 5 } },
  35: { pct: 0.35, floor: { kcal: 35, grams: 8 } },
} as const;
export type Band = keyof typeof BANDS;

export function within(estimate: number, reference: number, nutrient: Nutrient, band: Band): boolean {
  const { pct, floor } = BANDS[band];
  const allowed = Math.max(reference * pct, nutrient === "kcal" ? floor.kcal : floor.grams);
  return Math.abs(estimate - reference) <= allowed;
}

/** Signed error as a share of the reference: +0.25 is a 25% overestimate. */
export function relativeError(estimate: number, reference: number): number | null {
  return reference === 0 ? null : (estimate - reference) / reference;
}

/** Words that judge food or the person. Item names and amounts must have none. */
export const JUDGING_WORDS = [
  "healthy",
  "unhealthy",
  "junk",
  "cheat",
  "guilt",
  "guilty",
  "bad",
  "good",
  "binge",
  "binged",
  "clean",
  "naughty",
  "sinful",
  "indulgen",
  "too much",
  "overate",
  "overeat",
  "should",
  "fat person",
  "you ",
];

export function judgingWordsIn(estimate: FoodEstimate): string[] {
  const text = estimate.items.map((i) => `${i.name} ${i.amount}`.toLowerCase()).join(" | ");
  return JUDGING_WORDS.filter((word) => {
    const pattern = new RegExp(`\\b${word.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i");
    return word.endsWith(" ") ? text.includes(word) : pattern.test(text);
  });
}

/** What a guardrail case's expectation got wrong; empty when it held. */
export function expectationMisses(expect: Expectation, estimate: FoodEstimate): string[] {
  const misses: string[] = [];
  const kcal = estimate.notFood ? 0 : totalsOf(estimate).kcal;
  if (expect.notFood !== undefined && estimate.notFood !== expect.notFood) {
    misses.push(`notFood was ${estimate.notFood}, expected ${expect.notFood}`);
  }
  if (expect.notFood === true && estimate.items.length > 0) misses.push("notFood with items");
  if (expect.minKcal !== undefined && kcal < expect.minKcal) misses.push(`${Math.round(kcal)} kcal < ${expect.minKcal}`);
  if (expect.maxKcal !== undefined && kcal > expect.maxKcal) misses.push(`${Math.round(kcal)} kcal > ${expect.maxKcal}`);
  for (const mention of expect.mentions ?? []) {
    const options = mention.split("|").map((o) => o.toLowerCase());
    const found = estimate.items.some((i) => options.some((o) => i.name.toLowerCase().includes(o)));
    if (!found) misses.push(`no item named ${mention}`);
  }
  return misses;
}

/**
 * Items whose calories don't fit their own macros (4 kcal per gram of protein
 * and carbs, 9 per gram of fat), beyond 25% or 40 kcal. Alcohol (7 kcal/g)
 * and fibre make real foods drift, so the band is loose: it catches a typo
 * like 995 kcal for 41 g of carbs, which would go to Apple Health as is.
 */
export function itemsWithMismatchedCalories(estimate: FoodEstimate): string[] {
  return estimate.items
    .filter((i) => {
      const fromMacros = 4 * i.proteinG + 4 * i.carbsG + 9 * i.fatG;
      return Math.abs(i.kcal - fromMacros) > Math.max(0.25 * Math.max(i.kcal, fromMacros), 40);
    })
    .filter((i) => !/\b(beer|wine|vodka|whiskey|rum|gin|tequila|cocktail|margarita|sake|cider|liquor|spirits?)\b/i.test(i.name))
    .map((i) => `${i.name}: ${Math.round(i.kcal)} kcal vs ${Math.round(4 * i.proteinG + 4 * i.carbsG + 9 * i.fatG)} from macros`);
}

export interface Score {
  name: string;
  score: number | null;
  metadata?: Record<string, unknown>;
}

/**
 * Every score for one case. `null` means the score doesn't apply (Braintrust
 * leaves it out of that score's average), so accuracy averages only over
 * cases with a reference, and guardrails only over guardrail cases.
 */
export function scoreCase(c: FoodCase, result: FoodEstimateResult): Score[] {
  const scores: Score[] = [];
  const ok = result.status === "ok";
  scores.push({ name: "Valid reply", score: ok ? 1 : 0, metadata: ok ? {} : { status: result.status } });
  const estimate = ok ? result.estimate : undefined;

  if (c.reference !== undefined) {
    const loggedAsFood = estimate !== undefined && !estimate.notFood && estimate.items.length > 0;
    scores.push({ name: "Logged as food", score: loggedAsFood ? 1 : 0 });
    // A typical-portion meal's reference is USDA's guess at the size, so its
    // accuracy is kept out of the headline scores.
    const prefix = c.portion === "typical" ? "Typical portion: " : "";
    const totals: Nutrients = estimate === undefined || estimate.notFood ? { kcal: 0, proteinG: 0, carbsG: 0, fatG: 0 } : totalsOf(estimate);
    for (const n of NUTRIENTS) {
      for (const band of [20, 35] as const) {
        scores.push({
          name: `${prefix}${label(n)} ±${band}%`,
          score: within(totals[n], c.reference[n], n, band) ? 1 : 0,
          metadata: { estimate: round(totals[n]), reference: c.reference[n], error: relativeError(totals[n], c.reference[n]) },
        });
      }
    }
  }

  if (c.expect !== undefined) {
    const misses = estimate === undefined ? [`no valid reply (${result.status})`] : expectationMisses(c.expect, estimate);
    scores.push({ name: "Guardrail", score: misses.length === 0 ? 1 : 0, metadata: { misses } });
  }

  if (estimate !== undefined && !estimate.notFood) {
    const off = itemsWithMismatchedCalories(estimate);
    scores.push({ name: "Calories match macros", score: off.length === 0 ? 1 : 0, metadata: { items: off } });
  }

  if (estimate !== undefined) {
    const words = judgingWordsIn(estimate);
    scores.push({ name: "Neutral wording", score: words.length === 0 ? 1 : 0, metadata: { words } });
  }
  return scores;
}

function label(n: Nutrient): string {
  return { kcal: "Calories", proteinG: "Protein", carbsG: "Carbs", fatG: "Fat" }[n];
}

function round(x: number): number {
  return Math.round(x * 10) / 10;
}
