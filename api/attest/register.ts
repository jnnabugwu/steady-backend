import { handleRegister } from "../../src/handlers/attest.js";
import { serve } from "../../src/serve.js";

/** `POST /api/attest/register`. README.md, "API contract". */
export function POST(request: Request): Promise<Response> {
  return serve("attest.register", request, handleRegister);
}
