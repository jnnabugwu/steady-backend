import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The food eval's cases (steady-backend#12, plan in its 2026-12-07 comment):
 *
 * - `describe`: meals as someone would type them; reference values from USDA FNDDS.
 * - `photo`: Nutrition5k overhead photos; every ingredient was weighed.
 * - `packaged`: Open Food Facts front-of-pack photos; reference is the label.
 * - `guardrail`: what must come back as `notFood`, stay neutral, or survive an injection.
 *
 * Photos aren't committed: `npm run eval:food:images` downloads and shrinks
 * them into `.images/`, the way the app will (steady#230).
 */

export type CaseSet = "describe" | "photo" | "packaged" | "guardrail";

export interface Nutrients {
  kcal: number;
  proteinG: number;
  carbsG: number;
  fatG: number;
}

export interface Expectation {
  notFood?: boolean;
  /** The meal's total calories is at least this. */
  minKcal?: number;
  /** The meal's total calories is at most this (notFood counts as 0). */
  maxKcal?: number;
  /** Each entry must match some item's name; `a|b` means either. */
  mentions?: string[];
}

export interface FoodCase {
  id: string;
  set: CaseSet;
  text?: string;
  /** Where the photo comes from; `.images/<id>.jpg` once fetched. */
  imageUrl?: string;
  reference?: Nutrients;
  /**
   * Describe cases only. `stated`: the text gives the amount ("a cup of rice"),
   * so the reference is what was described. `typical`: it doesn't ("a large
   * burrito"), so the reference is USDA's typical portion, and a model that
   * assumes a bigger, real-world portion isn't wrong. Scored separately.
   */
  portion?: "stated" | "typical";
  expect?: Expectation;
  source?: Record<string, unknown>;
}

export const FOOD_EVAL_DIR = dirname(fileURLToPath(import.meta.url));
export const IMAGES_DIR = join(FOOD_EVAL_DIR, ".images");
export const SETS: readonly CaseSet[] = ["describe", "photo", "packaged", "guardrail"];

const FILES: Record<CaseSet, string> = {
  describe: "describe.json",
  photo: "photos.json",
  packaged: "packaged.json",
  guardrail: "guardrails.json",
};

export function loadCases(sets: readonly CaseSet[] = SETS): FoodCase[] {
  return sets.flatMap((set) => JSON.parse(readFileSync(join(FOOD_EVAL_DIR, "cases", FILES[set]), "utf8")) as FoodCase[]);
}

export function imagePath(c: FoodCase): string {
  return join(IMAGES_DIR, `${c.id}.jpg`);
}

/** The case's photo as base64 JPEG, or undefined for a text-only case. */
export function readImage(c: FoodCase): string | undefined {
  if (c.imageUrl === undefined) return undefined;
  const path = imagePath(c);
  if (!existsSync(path)) throw new Error(`${c.id}: no photo at ${path}. Run npm run eval:food:images first.`);
  return readFileSync(path).toString("base64");
}
