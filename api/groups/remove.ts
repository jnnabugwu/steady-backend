import { handleRemoveFromGroup } from "../../src/handlers/groups.js";
import { serve } from "../../src/serve.js";

/** `POST /api/groups/remove`. README.md, "Groups". */
export function POST(request: Request): Promise<Response> {
  return serve("groups.remove", request, handleRemoveFromGroup);
}
