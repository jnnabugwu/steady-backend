import { productionDeps } from "../../src/deps.js";
import { consoleLogger } from "../../src/log.js";
import { handleFoodEstimate } from "../../src/handlers/food.js";
import { jsonError } from "../../src/http.js";

/** `POST /api/food/estimate`, answered with JSON. README.md, "POST /api/food/estimate". */
export async function POST(request: Request): Promise<Response> {
  try {
    return await handleFoodEstimate(request, productionDeps());
  } catch {
    // productionDeps throws only for an unusable setting (ConfigError),
    // before the handler can log, so log the request here.
    consoleLogger({ route: "food.estimate", status: 500, latencyMs: 0, code: "server_error", reason: "config" });
    return jsonError("server_error");
  }
}
