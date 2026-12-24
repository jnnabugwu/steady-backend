import { productionDeps } from "../../../src/deps.js";
import { consoleLogger } from "../../../src/log.js";
import { handleCreateMember } from "../../../src/handlers/groups.js";
import { jsonError } from "../../../src/http.js";

/** `POST /api/groups/members`. README.md, "Groups". */
export async function POST(request: Request): Promise<Response> {
  try {
    return await handleCreateMember(request, productionDeps());
  } catch {
    // productionDeps throws only for an unusable setting (ConfigError),
    // before the handler can log, so log the request here.
    consoleLogger({ route: "groups.members.create", status: 500, latencyMs: 0, code: "server_error", reason: "config" });
    return jsonError("server_error");
  }
}
