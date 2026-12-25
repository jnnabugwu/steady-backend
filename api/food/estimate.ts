import { handleFoodEstimate } from "../../src/handlers/food.js";
import { serve } from "../../src/serve.js";

/** `POST /api/food/estimate`, answered with JSON. README.md, "POST /api/food/estimate". */
export function POST(request: Request): Promise<Response> {
  return serve("food.estimate", request, handleFoodEstimate);
}
