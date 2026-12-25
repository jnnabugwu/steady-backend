import type { FoodDeps } from "../deps.js";
import { ConfigError } from "../config.js";
import { failureReason } from "../failure.js";
import { estimateFood, FOOD_MODEL, type FoodEstimateResult } from "../food/estimate.js";
import { FOOD_MAX_BODY_BYTES, parseFoodRequest } from "../food/request.js";
import { HTTP_STATUS, jsonError, jsonResponse, type ErrorCode } from "../http.js";
import { checkFoodLimits } from "../rate-limit.js";
import { readVerifiedBody, refundOnce, requestLog } from "../request.js";
import { checkSubscription } from "../subscription/subscription.js";
import { classifyUpstreamError, describeUpstreamError } from "../upstream.js";

/**
 * The longest an estimate may run, from the request's start, before the
 * proxy gives up with `upstream_unavailable`: under the function's 60 s
 * `maxDuration` (vercel.json), so the app always gets an answer.
 */
export const FOOD_DEADLINE_MS = 50_000;

/**
 * HTTP status per error code. As the coach's, except `refusal`: the coach
 * sends it mid-stream with a 200, but an estimate isn't streamed, so it gets
 * its own non-2xx status.
 */
export const foodStatus = (code: ErrorCode): number => (code === "refusal" ? 422 : HTTP_STATUS[code]);

/**
 * `POST /api/food/estimate`: verify, validate, check the subscription, cap,
 * then ask the model for one estimate and answer with its JSON (README.md,
 * "POST /api/food/estimate").
 *
 * The order is the coach's: kill switch, body size, App Attest, body,
 * subscription (always required here), limits. An estimate counts only when
 * it comes back: any failure after the limits gives the counts back,
 * including its `requestId`'s, so a failed first attempt doesn't leave the id
 * marked as counted. A retry with the same `requestId` isn't counted again
 * (`checkFoodLimits`).
 */
export async function handleFoodEstimate(request: Request, deps: FoodDeps): Promise<Response> {
  const { started, fields, log, reject } = requestLog("food.estimate", deps, (code, limit) => jsonError(code, limit, foodStatus(code)));

  try {
    // The coach's kill switch covers estimates too, and touches nothing else.
    if (!deps.config.coachEnabled) return reject("coach_disabled");

    const verified = await readVerifiedBody(request, FOOD_MAX_BODY_BYTES, deps, fields);
    if (!verified.ok) return reject(verified.code, verified.reason);
    const { auth, text } = verified;
    const parsed = parseFoodRequest(text);
    if (!parsed.ok) return reject("bad_request", parsed.reason);
    const meal = parsed.request;
    fields.kind = meal.kind;

    // Always required: no build sends estimates without a subscription, so
    // there's no shadow mode to keep (the dev bypass still skips it).
    const gate = await checkSubscription(meal.subscription, auth, deps, fields, {
      required: true,
      appTransaction: meal.appTransaction,
    });
    if (!gate.allow) return reject(gate.code);

    const store = deps.store();
    const limit = await checkFoodLimits(
      store,
      {
        subject: auth.subject,
        kind: meal.kind,
        subscriptionId: gate.subscriber?.id ?? null,
        testFlight: gate.subscriber?.testFlight ?? false,
        requestId: meal.requestId,
      },
      deps.config,
      deps.now(),
    );
    if (!limit.ok) return reject("rate_limited", limit.scope, { retryAfter: limit.retryAfter, scope: limit.scope });
    if (limit.globalAlert) fields.alert = "global_daily_limit";
    fields.retry = limit.retry;

    const refund = refundOnce(store, limit.counted, fields);

    const called = Date.now();
    fields.preStreamMs = called - started;
    fields.model = FOOD_MODEL;
    const abort = new AbortController();
    let timedOut = false;
    const deadline = setTimeout(
      () => {
        timedOut = true;
        abort.abort();
      },
      Math.max(0, FOOD_DEADLINE_MS - (called - started)),
    );

    const settle = () => {
      clearTimeout(deadline);
      fields.upstreamMs = Date.now() - called;
    };
    let result: FoodEstimateResult;
    try {
      result = await estimateFood(
        deps.food(),
        {
          ...(meal.text === undefined ? {} : { text: meal.text }),
          ...(meal.photo === undefined ? {} : { image: { mediaType: "image/jpeg", data: meal.photo } }),
          locale: meal.locale,
        },
        FOOD_MODEL,
        abort.signal,
      );
      settle();
    } catch (error) {
      // Anthropic failed (or the client couldn't be built): not an estimate.
      settle();
      const failure = classifyUpstreamError(error);
      const code: ErrorCode = timedOut || failure === "aborted" ? "upstream_unavailable" : failure;
      fields.upstreamError = describeUpstreamError(error);
      await refund();
      return reject(code, error instanceof ConfigError ? "config" : undefined);
    }

    Object.assign(fields, {
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      cacheReadTokens: result.usage.cacheReadTokens,
      cacheWriteTokens: result.usage.cacheWriteTokens,
    });
    switch (result.status) {
      case "ok":
        fields.stopReason = "end_turn";
        log(200);
        return jsonResponse(200, result.estimate);
      case "refusal":
        // Unlike the coach's, a refusal doesn't count: no estimate came back.
        fields.stopReason = "refusal";
        await refund();
        return reject("refusal");
      case "invalid":
        // Cut off, or JSON that doesn't fit the schema or its rules: never
        // sent on to be written to Apple Health.
        fields.stopReason = result.stopReason;
        await refund();
        return reject("server_error", "invalid_reply");
    }
  } catch (error) {
    return reject("server_error", failureReason(error));
  }
}
