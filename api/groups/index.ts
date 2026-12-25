import { handleChangeGroup, handleCreateGroup, handleListGroups } from "../../src/handlers/groups.js";
import { serve } from "../../src/serve.js";

/** `GET /api/groups`. README.md, "Groups". */
export function GET(request: Request): Promise<Response> {
  return serve("groups.list", request, handleListGroups);
}

/** `POST /api/groups`. README.md, "Groups". */
export function POST(request: Request): Promise<Response> {
  return serve("groups.create", request, handleCreateGroup);
}

/** `PATCH /api/groups`. README.md, "Groups". */
export function PATCH(request: Request): Promise<Response> {
  return serve("groups.change", request, handleChangeGroup);
}
