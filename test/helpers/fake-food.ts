import Anthropic from "@anthropic-ai/sdk";
import type { Message, MessageCreateParamsNonStreaming } from "@anthropic-ai/sdk/resources/messages/messages";
import type { FoodEstimate, FoodModelClient } from "../../src/food/estimate.js";

/**
 * A scripted food estimate call: no network.
 *
 * The reply's shape (a thinking block, then one text block holding the JSON,
 * `stop_reason` and `usage`) is our reading of a structured-output Messages
 * reply, not a recording. The food eval (`evals/food/`) is what runs the
 * real one.
 */
export interface FoodScript {
  /** The estimate to answer with, as the model's JSON. */
  estimate?: FoodEstimate;
  /** Raw text instead of `estimate` (JSON that doesn't fit, say). */
  text?: string;
  stopReason?: Message["stop_reason"];
  /** Throw this instead of answering. */
  fail?: Error;
  /** Wait until aborted. */
  hang?: boolean;
}

export interface FoodCall {
  params: MessageCreateParamsNonStreaming;
  signal: AbortSignal | undefined;
}

/** Thinking text every scripted reply carries, so a test can prove it never reaches the app or the log. */
export const FOOD_THINKING_TEXT = "SECRET-FOOD-THINKING: looks like a big plate";

/**
 * Bytes that start like a JPEG (FF D8 FF E0), `size` long. Only the start is
 * a JPEG: the proxy checks the magic bytes, and Anthropic (faked here) would
 * decode the rest.
 */
export const jpegBytes = (size = 64): Buffer => {
  const bytes = Buffer.alloc(size, 0x42);
  bytes.set([0xff, 0xd8, 0xff, 0xe0], 0);
  return bytes;
};

export const sampleEstimate = (): FoodEstimate => ({
  items: [
    { name: "Scrambled eggs", amount: "2 large", kcal: 180, proteinG: 12, carbsG: 2, fatG: 14, confidence: "high" },
    { name: "Sourdough toast", amount: "1 slice", kcal: 120, proteinG: 4, carbsG: 23, fatG: 1, confidence: "medium" },
  ],
  notFood: false,
});

export class FakeFoodModel implements FoodModelClient {
  readonly calls: FoodCall[] = [];
  script: FoodScript;

  constructor(script: FoodScript = { estimate: sampleEstimate() }) {
    this.script = script;
  }

  readonly messages = {
    create: async (params: MessageCreateParamsNonStreaming, options?: { signal?: AbortSignal }): Promise<Message> => {
      const signal = options?.signal;
      this.calls.push({ params, signal });
      const script = this.script;
      if (script.fail !== undefined) throw script.fail;
      if (script.hang === true) {
        await new Promise<void>((resolve) => {
          if (signal?.aborted === true) resolve();
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        throw new Anthropic.APIUserAbortError();
      }
      const text = script.text ?? JSON.stringify(script.estimate ?? sampleEstimate());
      return {
        id: "msg_food_test",
        type: "message",
        role: "assistant",
        model: params.model,
        content: [
          { type: "thinking", thinking: FOOD_THINKING_TEXT, signature: "sig" },
          { type: "text", text, citations: null },
        ],
        stop_reason: script.stopReason ?? "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1500, output_tokens: 200, cache_read_input_tokens: 1060, cache_creation_input_tokens: 0 },
      } as unknown as Message;
    },
  };
}
