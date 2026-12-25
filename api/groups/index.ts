import { productionDeps } from "../../src/deps.js";
import { consoleLogger } from "../../src/log.js";
import { handleChangeGroup, handleCreateGroup, handleListGroups } from "../../src/handlers/groups.js";
import { jsonError } from "../../src/http.js";

/** `GET /api/groups`. README.md, "Groups". */
export async function GET(request: Request): Promise<Response> {
  try {
    return await handleListGroups(request, productionDeps());
  } catch {
    // productionDeps throws only for an unusable setting (ConfigError),
    // before the handler can log, so log the request here.
    consoleLogger({ route: "groups.list", status: 500, latencyMs: 0, code: "server_error", reason: "config" });
    return jsonError("server_error");
  }
}

/** `POST /api/groups`. README.md, "Groups". */
export async function POST(request: Request): Promise<Response> {
  try {
    return await handleCreateGroup(request, productionDeps());
  } catch {
    // As for GET.
    consoleLogger({ route: "groups.create", status: 500, latencyMs: 0, code: "server_error", reason: "config" });
    return jsonError("server_error");
  }
}

/** `PATCH /api/groups`. README.md, "Groups". */
export async function PATCH(request: Request): Promise<Response> {
  try {
    return await handleChangeGroup(request, productionDeps());
  } catch {
    // As for GET.
    consoleLogger({ route: "groups.change", status: 500, latencyMs: 0, code: "server_error", reason: "config" });
    return jsonError("server_error");
  }
}
