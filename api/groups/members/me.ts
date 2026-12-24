import { productionDeps } from "../../../src/deps.js";
import { consoleLogger } from "../../../src/log.js";
import { handleDeleteMember, handleRenameMember } from "../../../src/handlers/groups.js";
import { jsonError } from "../../../src/http.js";

/** `PATCH /api/groups/members/me`. README.md, "Groups". */
export async function PATCH(request: Request): Promise<Response> {
  try {
    return await handleRenameMember(request, productionDeps());
  } catch {
    // productionDeps throws only for an unusable setting (ConfigError),
    // before the handler can log, so log the request here.
    consoleLogger({ route: "groups.me.update", status: 500, latencyMs: 0, code: "server_error", reason: "config" });
    return jsonError("server_error");
  }
}

/** `DELETE /api/groups/members/me`. README.md, "Groups". */
export async function DELETE(request: Request): Promise<Response> {
  try {
    return await handleDeleteMember(request, productionDeps());
  } catch {
    // As for PATCH.
    consoleLogger({ route: "groups.me.delete", status: 500, latencyMs: 0, code: "server_error", reason: "config" });
    return jsonError("server_error");
  }
}
