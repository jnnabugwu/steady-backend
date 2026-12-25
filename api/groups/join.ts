import { handleJoinGroup } from "../../src/handlers/groups.js";
import { serve } from "../../src/serve.js";

/** `POST /api/groups/join`. README.md, "Groups". */
export function POST(request: Request): Promise<Response> {
  return serve("groups.join", request, handleJoinGroup);
}
