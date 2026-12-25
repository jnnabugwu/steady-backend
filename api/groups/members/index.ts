import { handleCreateMember } from "../../../src/handlers/groups.js";
import { serve } from "../../../src/serve.js";

/** `POST /api/groups/members`. README.md, "Groups". */
export function POST(request: Request): Promise<Response> {
  return serve("groups.members.create", request, handleCreateMember);
}
