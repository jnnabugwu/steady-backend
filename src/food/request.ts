import { z } from "zod";
import { SIGNED_TRANSACTION_MAX_CHARS } from "../coach/request.js";
import type { FoodKind } from "../rate-limit.js";
import type { SubscriptionProof } from "../subscription/subscription.js";

/**
 * The `/api/food/estimate` request body and its limits (README.md,
 * "POST /api/food/estimate").
 *
 * The app sends the meal as text, a photo, or both, plus the locale for
 * units and a `requestId` that's the same on every retry of the estimate
 * (so a retry isn't counted twice, `checkFoodLimits`); it never sends
 * instruction or prompt text (the server owns those, `instructions.ts`). Anything malformed or over a limit is a 400
 * `bad_request`.
 */

/** The most bytes a photo may have, decoded: the phone shrinks it first (steady#230). */
export const PHOTO_MAX_BYTES = 2 * 1024 * 1024;

/** The most characters (Unicode code points, Dart runes) in the meal's text, with or without a photo. */
export const FOOD_TEXT_MAX_CHARS = 1000;

/**
 * The most bytes a request body may have: a 2 MB photo is about 2.8 MB of
 * base64, plus the text, the locale and the subscription proof. Under
 * Vercel's 4.5 MB request body limit.
 */
export const FOOD_MAX_BODY_BYTES = 3 * 1024 * 1024;

/** The longest locale tag accepted (BCP 47's own advice for buffers is 35). */
export const LOCALE_MAX_CHARS = 35;

/**
 * A locale: a language, then up to three subtags (`en`, `en-US`, `zh-Hant-TW`).
 * Dart's `Platform.localeName` style (`en_US`) is accepted and sent on with
 * hyphens. Strict, because it reaches the model as text.
 */
const LOCALE_PATTERN = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,3}$/;

/**
 * Standard base64's alphabet with up to two `=` of padding. The length is
 * checked apart (a multiple of 4). A single character class, so it runs in
 * one pass over a few MB.
 */
const BASE64_CHARS = /^[A-Za-z0-9+/]+={0,2}$/;

/** A JPEG starts with an SOI marker and then another marker: FF D8 FF. */
const JPEG_MAGIC = [0xff, 0xd8, 0xff] as const;

/** A validated request. */
export interface FoodRequest {
  kind: FoodKind;
  /** The meal's text, trimmed; `undefined` when a photo came alone. */
  text?: string;
  /** The photo, standard base64 of a JPEG, as sent. */
  photo?: string;
  /** Hyphenated BCP 47 tag. */
  locale: string;
  /** The app's id for this estimate, a UUID, in lower case: the same on every retry of it. */
  requestId: string;
  subscription?: SubscriptionProof;
  /** StoreKit's signed `AppTransaction`, when the app sent one: says a TestFlight install. */
  appTransaction?: string;
}

/** A UUID in its usual 8-4-4-4-12 hex form (zod's `uuid`: an RFC 9562 version and variant, or the nil or max UUID). */
const requestIdSchema = z.uuid();

const bodySchema = z.strictObject({
  text: z.string().optional(),
  photo: z.string().min(1).optional(),
  locale: z.string().min(1).max(LOCALE_MAX_CHARS),
  requestId: z.string().max(36),
  subscription: z
    .strictObject({
      store: z.literal("app_store"),
      signedTransaction: z.string().min(1).max(SIGNED_TRANSACTION_MAX_CHARS),
    })
    .optional(),
  appTransaction: z.string().min(1).max(SIGNED_TRANSACTION_MAX_CHARS).optional(),
});

/** Why a body was rejected. For tests and logs; never sent to the app. */
export type FoodRejectReason =
  | "json"
  | "schema"
  | "locale"
  | "request_id"
  | "no_meal"
  | "text_too_long"
  | "photo_base64"
  | "photo_too_large"
  | "photo_not_jpeg";

export type FoodParseResult = { ok: true; request: FoodRequest } | { ok: false; reason: FoodRejectReason };

const codePoints = (s: string): number => Array.from(s).length;

/** Decoded size of valid padded base64. */
const decodedBytes = (b64: string): number => (b64.length / 4) * 3 - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);

function checkPhoto(photo: string): FoodRejectReason | null {
  if (photo.length % 4 !== 0 || !BASE64_CHARS.test(photo)) return "photo_base64";
  if (decodedBytes(photo) > PHOTO_MAX_BYTES) return "photo_too_large";
  const head = Buffer.from(photo.slice(0, 4), "base64");
  if (!JPEG_MAGIC.every((byte, i) => head[i] === byte)) return "photo_not_jpeg";
  return null;
}

/** Parses and validates a raw request body. */
export function parseFoodRequest(raw: string): FoodParseResult {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, reason: "json" };
  }
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) return { ok: false, reason: "schema" };
  const { text: rawText, photo, locale, requestId, subscription, appTransaction } = parsed.data;

  if (!LOCALE_PATTERN.test(locale)) return { ok: false, reason: "locale" };
  if (!requestIdSchema.safeParse(requestId).success) return { ok: false, reason: "request_id" };

  // The limit is on what was sent, before trimming, as the app counts it.
  if (rawText !== undefined && codePoints(rawText) > FOOD_TEXT_MAX_CHARS) return { ok: false, reason: "text_too_long" };
  const text = rawText?.trim() === "" ? undefined : rawText?.trim();

  if (photo !== undefined) {
    const problem = checkPhoto(photo);
    if (problem !== null) return { ok: false, reason: problem };
  } else if (text === undefined) {
    return { ok: false, reason: "no_meal" };
  }

  return {
    ok: true,
    request: {
      kind: photo === undefined ? "described" : "photo",
      ...(text === undefined ? {} : { text }),
      ...(photo === undefined ? {} : { photo }),
      locale: locale.replaceAll("_", "-"),
      requestId: requestId.toLowerCase(),
      ...(subscription === undefined ? {} : { subscription }),
      ...(appTransaction === undefined ? {} : { appTransaction }),
    },
  };
}
