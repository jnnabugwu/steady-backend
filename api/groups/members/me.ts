import { handleDeleteMember, handleRenameMember } from "../../../src/handlers/groups.js";
import { serve } from "../../../src/serve.js";

/** `PATCH /api/groups/members/me`. README.md, "Groups". */
export function PATCH(request: Request): Promise<Response> {
  return serve("groups.me.update", request, handleRenameMember);
}

/** `DELETE /api/groups/members/me`. README.md, "Groups". */
export function DELETE(request: Request): Promise<Response> {
  return serve("groups.me.delete", request, handleDeleteMember);
}
