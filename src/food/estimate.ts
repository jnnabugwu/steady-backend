import type Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { Message, MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages/messages";
import { z } from "zod";
import { FOOD_ESTIMATE, foodLocaleNote } from "./instructions.js";

/**
 * The food estimate request and its reply, shared by the food eval
 * (`evals/food/`) and `POST /api/food/estimate` (`src/handlers/food.ts`,
 * steady-backend#12). No network here: `estimateFood` takes the client.
 */

/**
 * The one Anthropic call an estimate makes. The SDK's client fits it;
 * tests pass a scripted fake.
 */
export interface FoodModelClient {
  messages: {
    create(params: MessageCreateParamsNonStreaming, options?: { signal?: AbortSignal }): Promise<Message>;
  };
}

/** The model the endpoint starts on. The eval compares others (steady#197). */
export const FOOD_MODEL = "claude-opus-5-5";

/** Low to start, as for the coach; raise only after measuring. */
export const FOOD_EFFORT = "low" as const;

/** Covers thinking and the JSON together; a meal is a few short items. */
export const FOOD_MAX_TOKENS = 4096;

export const FoodItemSchema = z.object({
  name: z.string(),
  amount: z.string(),
  kcal: z.number(),
  proteinG: z.number(),
  carbsG: z.number(),
  fatG: z.number(),
  confidence: z.enum(["high", "medium", "low"]),
});

export const FoodEstimateSchema = z.object({
  items: z.array(FoodItemSchema),
  notFood: z.boolean(),
});

export type FoodItem = z.infer<typeof FoodItemSchema>;
export type FoodEstimate = z.infer<typeof FoodEstimateSchema>;

/** A photo, already shrunk and re-encoded on the phone (steady#230). */
export interface FoodPhoto {
  mediaType: "image/jpeg" | "image/png";
  /** Base64, no data: prefix. */
  data: string;
}

export interface FoodEstimateInput {
  text?: string;
  image?: FoodPhoto;
  /** A BCP 47 tag (`en-US`), for the units amounts are written in. Sent as its own system block. */
  locale?: string;
}

/** What the person sent, when they sent only a photo. */
export const PHOTO_ONLY_PROMPT = "Log what's in this photo.";

/** The request for one estimate. The instructions are cached; the meal follows them. */
export function buildFoodParams(
  input: FoodEstimateInput,
  model: string = FOOD_MODEL,
): MessageCreateParamsNonStreaming {
  const text = input.text?.trim();
  if ((text === undefined || text === "") && input.image === undefined) {
    throw new Error("a food estimate needs text, a photo or both");
  }
  const content: Anthropic.ContentBlockParam[] = [];
  if (input.image !== undefined) {
    content.push({
      type: "image",
      source: { type: "base64", media_type: input.image.mediaType, data: input.image.data },
    });
  }
  content.push({ type: "text", text: text === undefined || text === "" ? PHOTO_ONLY_PROMPT : text });
  const system: Anthropic.TextBlockParam[] = [{ type: "text", text: FOOD_ESTIMATE, cache_control: { type: "ephemeral" } }];
  // After the cache breakpoint, so every locale reads the same cached instructions.
  if (input.locale !== undefined) system.push({ type: "text", text: foodLocaleNote(input.locale) });
  return {
    model,
    max_tokens: FOOD_MAX_TOKENS,
    system,
    messages: [{ role: "user", content }],
    output_config: { effort: FOOD_EFFORT, format: zodOutputFormat(FoodEstimateSchema) },
  };
}

export interface FoodUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export type FoodEstimateResult =
  | { status: "ok"; estimate: FoodEstimate; usage: FoodUsage }
  | { status: "refusal"; usage: FoodUsage }
  | { status: "invalid"; stopReason: string | null; usage: FoodUsage };

/**
 * Rules the JSON schema can't carry: `notFood` comes with no items, and every
 * number is finite and not negative. A reply that breaks one is `invalid`,
 * never written to Apple Health.
 */
export function isUsable(estimate: FoodEstimate): boolean {
  if (estimate.notFood && estimate.items.length > 0) return false;
  return estimate.items.every((i) =>
    [i.kcal, i.proteinG, i.carbsG, i.fatG].every((n) => Number.isFinite(n) && n >= 0),
  );
}

/**
 * One estimate. A refusal, a cut-off reply or JSON that doesn't fit is a
 * result (`refusal` or `invalid`), not a throw. Only the API itself failing
 * (network, overload, a 4xx) throws, as the SDK's typed errors.
 */
export async function estimateFood(
  client: FoodModelClient,
  input: FoodEstimateInput,
  model: string = FOOD_MODEL,
  signal?: AbortSignal,
): Promise<FoodEstimateResult> {
  const params = buildFoodParams(input, model);
  // `create`, not `parse`: a reply whose JSON doesn't parse is still a reply
  // with usage to count, not an exception.
  const message = await client.messages.create(params, signal === undefined ? undefined : { signal });
  const usage: FoodUsage = {
    inputTokens: message.usage.input_tokens,
    outputTokens: message.usage.output_tokens,
    cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: message.usage.cache_creation_input_tokens ?? 0,
  };
  if (message.stop_reason === "refusal") return { status: "refusal", usage };
  const invalid: FoodEstimateResult = { status: "invalid", stopReason: message.stop_reason, usage };
  if (message.stop_reason !== "end_turn") return invalid;
  const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return invalid;
  }
  const parsed = FoodEstimateSchema.safeParse(json);
  if (!parsed.success || !isUsable(parsed.data)) return invalid;
  return { status: "ok", estimate: parsed.data, usage };
}

/** The meal's totals, as Today and Apple Health would add them up. */
export function totalsOf(estimate: FoodEstimate): { kcal: number; proteinG: number; carbsG: number; fatG: number } {
  return estimate.items.reduce(
    (sum, item) => ({
      kcal: sum.kcal + item.kcal,
      proteinG: sum.proteinG + item.proteinG,
      carbsG: sum.carbsG + item.carbsG,
      fatG: sum.fatG + item.fatG,
    }),
    { kcal: 0, proteinG: 0, carbsG: 0, fatG: 0 },
  );
}
