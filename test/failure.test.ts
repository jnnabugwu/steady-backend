import { describe, expect, test } from "vitest";
import { ConfigError } from "../src/config.js";
import { failureReason } from "../src/failure.js";
import { handleChallenge, handleRegister } from "../src/handlers/attest.js";
import { handleFoodEstimate } from "../src/handlers/food.js";
import { handleCreateMember } from "../src/handlers/groups.js";
import { handleReply } from "../src/handlers/reply.js";
import { StoreError } from "../src/store/store.js";
import { bypassRequest, chatBody, makeDeps } from "./helpers/harness.js";

const SECRET = "made-up-secret-in-an-error";
const failures: [string, Error][] = [
  ["config", new ConfigError(SECRET)],
  ["store", new StoreError(new Error(`${SECRET}, command was: ["get"]`))],
  ["ECONNREFUSED", Object.assign(new Error(SECRET), { code: "ECONNREFUSED" })],
  ["unexpected", new Error(SECRET)],
  ["unexpected", Object.assign(new Error(SECRET), { code: `not a code: ${SECRET}` })],
];

const meal = JSON.stringify({ text: "two eggs", requestId: "5b0c2f0e-8f0e-4a53-9d43-1c1f6a3f1c11", locale: "en-US" });
const registration = JSON.stringify({ keyId: "a2V5", attestation: "a2V5", challenge: "A".repeat(43) });

describe("server_error says what broke, and never the error's message", () => {
  test.each(failures)("%s, on every endpoint that uses the store", async (reason, error) => {
    const requests = [
      ["attest.challenge", handleChallenge, ""],
      ["attest.register", handleRegister, registration],
      ["coach.reply", handleReply, chatBody()],
      ["food.estimate", handleFoodEstimate, meal],
      ["groups.members.create", handleCreateMember, JSON.stringify({ name: "Maya" })],
    ] as const;
    for (const [route, handle, body] of requests) {
      const deps = makeDeps();
      deps.store = () => {
        throw error;
      };
      const response = await handle(bypassRequest(body), deps);
      expect(response.status, route).toBe(500);
      expect(deps.logs, route).toHaveLength(1);
      expect(deps.logs[0]).toMatchObject({ route, status: 500, code: "server_error", reason });
      expect(JSON.stringify(deps.logs) + (await response.text())).not.toContain(SECRET);
    }
  });

  test("a missing Anthropic key is config, for the coach and for food", async () => {
    const coach = makeDeps();
    coach.upstream = () => {
      throw new ConfigError(SECRET);
    };
    await handleReply(bypassRequest(chatBody()), coach);
    expect(coach.logs).toMatchObject([{ code: "server_error", reason: "config", refunded: true }]);

    const food = makeDeps();
    food.food = () => {
      throw new ConfigError(SECRET);
    };
    await handleFoodEstimate(bypassRequest(meal), food);
    expect(food.logs).toMatchObject([{ code: "server_error", reason: "config", refunded: true }]);
    expect(JSON.stringify([coach.logs, food.logs])).not.toContain(SECRET);
  });

  test("something thrown that isn't an error is unexpected", () => {
    for (const thrown of [undefined, null, "text", 5]) expect(failureReason(thrown)).toBe("unexpected");
  });
});
