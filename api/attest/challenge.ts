import { handleChallenge } from "../../src/handlers/attest.js";
import { serve } from "../../src/serve.js";

/** `GET /api/attest/challenge`. README.md, "API contract". */
export function GET(request: Request): Promise<Response> {
  return serve("attest.challenge", request, handleChallenge);
}
