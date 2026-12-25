import { productionDeps, type Deps } from "./deps.js";
import { jsonError } from "./http.js";
import { consoleLogger, type LogEntry } from "./log.js";

/**
 * Runs an `api/` endpoint's handler with the production dependencies.
 * `onError` is the shape of its errors: JSON, unless it's the coach's.
 */
export async function serve(
  route: LogEntry["route"],
  request: Request,
  handle: (request: Request, deps: Deps) => Promise<Response>,
  onError: (code: "server_error") => Response = jsonError,
): Promise<Response> {
  try {
    return await handle(request, productionDeps());
  } catch {
    // productionDeps throws only for an unusable setting (ConfigError),
    // before the handler can log, so log the request here.
    consoleLogger({ route, status: 500, latencyMs: 0, code: "server_error", reason: "config" });
    return onError("server_error");
  }
}
