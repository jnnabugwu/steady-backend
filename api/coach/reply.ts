import { handleReply } from "../../src/handlers/reply.js";
import { sseError } from "../../src/http.js";
import { serve } from "../../src/serve.js";

/** `POST /api/coach/reply`, streamed as SSE. README.md, "API contract". */
export function POST(request: Request): Promise<Response> {
  return serve("coach.reply", request, handleReply, sseError);
}
