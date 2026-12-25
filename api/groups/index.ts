import { handleChangeGroup, handleCreateGroup, handleListGroups, SHARED_ENDPOINTS, type Endpoint } from "../../src/handlers/groups.js";
import { serve } from "../../src/serve.js";

/**
 * `/api/groups`, and the paths vercel.json rewrites here (`SHARED_ENDPOINTS`).
 * A rewritten request still has the URL it was sent to. README.md, "Groups".
 */
async function answer(request: Request, own?: Endpoint): Promise<Response> {
  const shared = SHARED_ENDPOINTS[new URL(request.url).pathname];
  const endpoint = shared === undefined ? own : shared[request.method];
  if (endpoint === undefined) return new Response(null, { status: 405 });
  return serve(endpoint.route, request, endpoint.handle);
}

export const GET = (request: Request) => answer(request, { route: "groups.list", handle: handleListGroups });
export const POST = (request: Request) => answer(request, { route: "groups.create", handle: handleCreateGroup });
export const PATCH = (request: Request) => answer(request, { route: "groups.change", handle: handleChangeGroup });
export const PUT = (request: Request) => answer(request);
