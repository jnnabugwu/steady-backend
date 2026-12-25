import { handleLeaveGroup } from "../../src/handlers/groups.js";
import { serve } from "../../src/serve.js";

/** `POST /api/groups/leave`. README.md, "Groups". */
export function POST(request: Request): Promise<Response> {
  return serve("groups.leave", request, handleLeaveGroup);
}
