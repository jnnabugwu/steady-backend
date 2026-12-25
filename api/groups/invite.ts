import { handleInvite } from "../../src/handlers/groups.js";
import { serve } from "../../src/serve.js";

/** `POST /api/groups/invite`. README.md, "Groups". */
export function POST(request: Request): Promise<Response> {
  return serve("groups.invite", request, handleInvite);
}
