import type Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import type { MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages/messages";
import { z } from "zod";
import { FOOD_ESTIMATE } from "./instructions.js";

/**
 * The food estimate request and its reply, shared by the food eval
 * (`evals/food/`) and, later, `POST /api/food/estimate` (steady-backend#12).
 * No network here: `estimateFood` takes the client.
 */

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
  return {
    model,
    max_tokens: FOOD_MAX_TOKENS,
    system: [{ type: "text", text: FOOD_ESTIMATE, cache_control: { type: "ephemeral" } }],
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

/** One estimate. A refusal or a reply that doesn't parse is a result, not a throw. */
export async function estimateFood(
  client: Anthropic,
  input: FoodEstimateInput,
  model: string = FOOD_MODEL,
  signal?: AbortSignal,
): Promise<FoodEstimateResult> {
  const params = buildFoodParams(input, model);
  const message = await client.messages.parse(params, signal === undefined ? undefined : { signal });
  const usage: FoodUsage = {
    inputTokens: message.usage.input_tokens,
    outputTokens: message.usage.output_tokens,
    cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: message.usage.cache_creation_input_tokens ?? 0,
  };
  if (message.stop_reason === "refusal") return { status: "refusal", usage };
  // Parsed again with the schema: the request's static type has lost the format's.
  const parsed = FoodEstimateSchema.safeParse(message.parsed_output);
  if (message.stop_reason !== "end_turn" || !parsed.success) {
    return { status: "invalid", stopReason: message.stop_reason, usage };
  }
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
