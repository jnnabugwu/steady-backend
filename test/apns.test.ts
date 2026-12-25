import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { createServer, type Http2Server, type ServerHttp2Session } from "node:http2";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { readConfig } from "../src/config.js";
import { ApnsPusher, type Push } from "../src/groups/apns.js";
import { TEST_NOW } from "./helpers/harness.js";

/**
 * Against a real HTTP/2 server that answers as Apple's docs say it does. The
 * status codes and reasons are Apple's; the server isn't.
 */
describe("ApnsPusher", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const base64 = Buffer.from(pem).toString("base64");

  let server: Http2Server;
  let host: string;
  let answer: { status: number; body?: string } | "hang" | "drop";
  let requests: { headers: Record<string, unknown>; body: string }[];
  const sessions = new Set<ServerHttp2Session>();

  beforeAll(async () => {
    server = createServer();
    server.on("session", (session) => {
      sessions.add(session);
      session.on("close", () => sessions.delete(session));
      session.on("error", () => {});
    });
    server.on("stream", (stream, headers) => {
      let body = "";
      stream.on("error", () => {});
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => (body += chunk));
      stream.on("end", () => {
        requests.push({ headers, body });
        if (answer === "hang") return;
        if (answer === "drop") return stream.session?.destroy();
        stream.respond({ ":status": answer.status });
        stream.end(answer.body ?? "");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    host = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    for (const session of sessions) session.destroy();
    server.close();
  });
  beforeEach(() => {
    answer = { status: 200 };
    requests = [];
  });

  const pusher = (key = base64, timeoutMs = 2_000) =>
    new ApnsPusher({ key, keyId: "TESTKEY123", teamId: "TESTTEAM12" }, "com.example.app", { sandbox: `${host}`, production: "http://127.0.0.1:1" }, timeoutMs);
  const push = (changes: Partial<Push> = {}): Push => ({
    token: "ab".repeat(32),
    environment: "sandbox",
    payload: { aps: { alert: { title: "Zoë waved at you" } } },
    quiet: false,
    expiresAt: new Date("2026-11-03T00:00:00.500Z"),
    ...changes,
  });

  test("sends what Apple asks for, signed with the key", async () => {
    expect(await pusher().send(push(), TEST_NOW)).toEqual({ kind: "sent" });
    const { headers, body } = requests[0]!;
    expect(headers).toMatchObject({
      ":method": "POST",
      ":path": `/3/device/${"ab".repeat(32)}`,
      "apns-topic": "com.example.app",
      "apns-push-type": "alert",
      "apns-priority": "10",
      "apns-expiration": "1793664000",
    });
    expect(JSON.parse(body)).toEqual(push().payload);
    const [head, claims, signature] = (headers.authorization as string).replace("bearer ", "").split(".") as [string, string, string];
    const read = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString()) as unknown;
    expect(read(head)).toEqual({ alg: "ES256", kid: "TESTKEY123" });
    expect(read(claims)).toEqual({ iss: "TESTTEAM12", iat: TEST_NOW.getTime() / 1000 });
    const key = { key: createPublicKey(publicKey.export({ type: "spki", format: "pem" })), dsaEncoding: "ieee-p1363" as const };
    expect(verify("sha256", Buffer.from(`${head}.${claims}`), key, Buffer.from(signature, "base64url"))).toBe(true);
  });

  test("a quiet one goes at the lower priority, and each environment to its own server", async () => {
    await pusher().send(push({ quiet: true }), TEST_NOW);
    expect(requests[0]!.headers["apns-priority"]).toBe("5");
    // Nothing listens there, so an answer would mean it went to the wrong one.
    expect(await pusher().send(push({ environment: "production" }), TEST_NOW)).toEqual({ kind: "unknown", reason: "apns_no_answer" });
    expect(requests).toHaveLength(1);
  });

  test("uses one signed token for 45 minutes, and a new one after Apple calls it expired", async () => {
    const one = pusher();
    const after = (minutes: number) => new Date(TEST_NOW.getTime() + minutes * 60_000);
    for (const minutes of [0, 44, 45]) await one.send(push(), after(minutes));
    answer = { status: 403, body: '{"reason":"ExpiredProviderToken"}' };
    expect(await one.send(push(), after(46))).toEqual({ kind: "refused", reason: "apns_403_ExpiredProviderToken" });
    await one.send(push(), after(47));
    const tokens = requests.map((r) => r.headers.authorization);
    expect(tokens.map((token) => tokens.indexOf(token))).toEqual([0, 0, 2, 2, 4]);
  });

  test.each([
    [410, '{"reason":"Unregistered","timestamp":1793620800000}', { kind: "gone" }],
    [410, '{"reason":"ExpiredToken"}', { kind: "gone" }],
    [400, '{"reason":"BadDeviceToken"}', { kind: "gone" }],
    // Our mistake, not the token's.
    [400, '{"reason":"DeviceTokenNotForTopic"}', { kind: "refused", reason: "apns_400_DeviceTokenNotForTopic" }],
    [503, "", { kind: "refused", reason: "apns_503_other" }],
    [500, '{"reason":"Maya waved at you"}', { kind: "refused", reason: "apns_500_other" }],
  ])("%i %s", async (status, body, expected) => {
    answer = { status, body };
    expect(await pusher().send(push(), TEST_NOW)).toEqual(expected);
  });

  test("no answer in time, or a dropped connection, is unknown", async () => {
    for (const what of ["hang", "drop"] as const) {
      answer = what;
      expect(await pusher(base64, 200).send(push(), TEST_NOW), what).toEqual({ kind: "unknown", reason: "apns_no_answer" });
    }
  });

  test("takes the .p8 as base64, as it is, or with \\n for line breaks; anything else is a setting to fix", async () => {
    for (const key of [base64, pem, pem.replaceAll("\n", "\\n")]) expect(await pusher(key).send(push(), TEST_NOW)).toEqual({ kind: "sent" });
    const other = generateKeyPairSync("ec", { namedCurve: "secp384r1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    for (const key of ["nonsense", other, base64.slice(0, 40)]) expect(() => pusher(key)).toThrow("APNS_KEY isn't an Apple push key");
  });

  test("config needs both parts, and takes the team from the app id", () => {
    expect(readConfig({ APNS_KEY: base64 }).apnsKey).toBeUndefined();
    expect(readConfig({ APNS_KEY_ID: "TESTKEY123" }).apnsKey).toBeUndefined();
    expect(readConfig({ APNS_KEY: base64, APNS_KEY_ID: " TESTKEY123\n", APP_ATTEST_APP_ID: "TESTTEAM12.com.example.app" }).apnsKey).toEqual({
      key: base64,
      keyId: "TESTKEY123",
      teamId: "TESTTEAM12",
    });
  });
});
