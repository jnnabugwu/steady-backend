import { createHash, verify as verifySignature, X509Certificate } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, test } from "vitest";
import { readConfig, SUBSCRIPTION_PRODUCTS } from "../src/config.js";
import { APPLE_ROOT_CA_G3_PEM, APPLE_ROOT_CA_G3_SHA256 } from "../src/subscription/apple-root.js";
import { AppStoreVerifier } from "../src/subscription/app-store.js";
import { createAppStoreFixture, TEST_BUNDLE_ID, type AppStoreFixture } from "./helpers/app-store-fixtures.js";
import { TEST_NOW } from "./helpers/harness.js";

let store: AppStoreFixture;
let other: AppStoreFixture;
beforeAll(async () => {
  [store, other] = await Promise.all([createAppStoreFixture(), createAppStoreFixture()]);
});

const verifier = (overrides: Partial<ConstructorParameters<typeof AppStoreVerifier>[0]> = {}) =>
  new AppStoreVerifier({
    roots: [store.rootPem],
    bundleId: TEST_BUNDLE_ID,
    appAppleId: 6826394186,
    products: SUBSCRIPTION_PRODUCTS,
    acceptSandbox: true,
    ...overrides,
  });

const verify = async (jws: string, options: Parameters<typeof verifier>[0] = {}, now = TEST_NOW) =>
  verifier(options).verify({ store: "app_store", signedTransaction: jws }, now);

describe("Apple Root CA - G3", () => {
  test("the pinned PEM matches its published SHA-256 fingerprint", () => {
    const der = new X509Certificate(APPLE_ROOT_CA_G3_PEM).raw;
    const fingerprint = createHash("sha256").update(der).digest("hex").toUpperCase().match(/../g)?.join(":");
    expect(fingerprint).toBe(APPLE_ROOT_CA_G3_SHA256);
  });
});

describe("a transaction that counts", () => {
  test("an active sandbox subscription: its id is the original transaction id, until expiresDate", async () => {
    const jws = await store.transaction();
    expect(await verify(jws)).toEqual({
      ok: true,
      id: "app_store:sandbox:2000000999000001",
      storeSubscriptionId: "2000000999000001",
      transactionId: "2000000999000002",
      entitledUntil: TEST_NOW.getTime() + 6 * 24 * 60 * 60 * 1000,
      environment: "sandbox",
    });
  });

  test("a production purchase", async () => {
    const jws = await store.transaction({ environment: "Production" });
    expect(await verify(jws)).toMatchObject({ ok: true, id: "app_store:production:2000000999000001", environment: "production" });
  });

  test("the yearly product too", async () => {
    expect(await verify(await store.transaction({ productId: "steady_yearly" }))).toMatchObject({ ok: true });
  });

  test("a renewal keeps the same id: it's the original transaction id, not this transaction's", async () => {
    const renewal = await store.transaction({ transactionId: "2000000999000077" });
    expect(await verify(renewal)).toMatchObject({ ok: true, id: "app_store:sandbox:2000000999000001" });
  });
});

describe("a transaction that doesn't count", () => {
  test("expired, including exactly at expiresDate", async () => {
    expect(await verify(await store.transaction({ expiresDate: TEST_NOW.getTime() - 1 }))).toEqual({ ok: false, reason: "expired" });
    expect(await verify(await store.transaction({ expiresDate: TEST_NOW.getTime() }))).toEqual({ ok: false, reason: "expired" });
  });

  test("revoked (refunded)", async () => {
    const jws = await store.transaction({ revocationDate: TEST_NOW.getTime() - 1000 });
    expect(await verify(jws)).toEqual({ ok: false, reason: "revoked" });
  });

  test("another product, or not an auto-renewable subscription", async () => {
    expect(await verify(await store.transaction({ productId: "someone_elses_product" }))).toEqual({ ok: false, reason: "product" });
    expect(await verify(await store.transaction({ type: "Non-Consumable" }))).toEqual({ ok: false, reason: "product" });
  });

  test("another app's purchase", async () => {
    expect(await verify(await store.transaction({ bundleId: "com.example.other" }))).toEqual({ ok: false, reason: "app" });
  });

  test("Xcode's and local testing's transactions, which Apple doesn't sign", async () => {
    // Apple's library skips the signature for these environments, so they
    // must never reach it.
    expect(await verify(await store.transaction({ environment: "Xcode" }))).toEqual({ ok: false, reason: "environment" });
    expect(await verify(await store.transaction({ environment: "LocalTesting" }))).toEqual({ ok: false, reason: "environment" });
  });

  test("sandbox, where sandbox isn't accepted", async () => {
    expect(await verify(await store.transaction(), { acceptSandbox: false })).toEqual({ ok: false, reason: "environment" });
  });
});

describe("the test fixture", () => {
  // Our own CA, so these check the fixture, not Apple: a markerless leaf has to be a
  // real certificate for the signing key, or the marker test passes for the wrong reason.
  test("signer and omitLeafMarker compose: the leaf is the signer's, matches its key, and has no marker", async () => {
    const jws = await store.transaction({}, { signer: other, omitLeafMarker: true });
    const [header, payload, signature] = jws.split(".") as [string, string, string];
    const { x5c } = JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as { x5c: string[] };
    const leaf = new X509Certificate(Buffer.from(x5c[0] ?? "", "base64"));
    const intermediate = new X509Certificate(Buffer.from(x5c[1] ?? "", "base64"));
    expect(leaf.checkIssued(intermediate)).toBe(true);
    expect(leaf.verify(intermediate.publicKey)).toBe(true);
    expect(intermediate.subject).toBe(new X509Certificate(Buffer.from(other.chain.intermediate.rawData)).subject);
    expect(
      verifySignature(
        "sha256",
        Buffer.from(`${header}.${payload}`),
        { key: leaf.publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature, "base64url"),
      ),
    ).toBe(true);
    expect(leaf.raw.includes(Buffer.from("2a864886f7636406 0b01".replace(/ /g, ""), "hex"))).toBe(false);
    // And the verifier, trusting the signer's root, refuses it.
    expect(await verify(jws, { roots: [other.rootPem] })).toEqual({ ok: false, reason: "signature" });
  });
});

describe("a transaction that isn't Apple's", () => {
  test("signed under another root", async () => {
    expect(await verify(await other.transaction())).toEqual({ ok: false, reason: "signature" });
  });

  test("a leaf without the App Store receipt-signing marker", async () => {
    expect(await verify(await store.transaction({}, { omitLeafMarker: true }))).toEqual({ ok: false, reason: "signature" });
  });

  test("a payload changed after signing (a later expiry pasted in)", async () => {
    const [header, , signature] = (await store.transaction({ expiresDate: TEST_NOW.getTime() - 1 })).split(".");
    const [, payload] = (await store.transaction({ expiresDate: TEST_NOW.getTime() + 1e10 })).split(".");
    expect(await verify(`${header}.${payload}.${signature}`)).toEqual({ ok: false, reason: "signature" });
  });

  test("a payload switched from Production to Sandbox after signing", async () => {
    const [header, , signature] = (await store.transaction({ environment: "Production" })).split(".");
    const [, payload] = (await store.transaction({ environment: "Sandbox" })).split(".");
    expect(await verify(`${header}.${payload}.${signature}`)).toEqual({ ok: false, reason: "signature" });
  });

  test("not a JWS at all", async () => {
    expect(await verify("not-a-jws")).toEqual({ ok: false, reason: "malformed" });
    expect(await verify("a.b.c")).toEqual({ ok: false, reason: "malformed" });
  });
});

describe("configuration", () => {
  test("the bundle id comes from APP_ATTEST_APP_ID, and the App Store id defaults to Steady's", () => {
    const config = readConfig({});
    expect(config.bundleId).toBe("com.jmagic.steady");
    expect(config.appAppleId).toBe(6826394186);
    expect(config.acceptSandbox).toBe(true);
    expect(config.requireSubscription).toBe(false);
  });

  test("the subscription is required only when COACH_REQUIRE_SUBSCRIPTION is exactly true", () => {
    expect(readConfig({ COACH_REQUIRE_SUBSCRIPTION: "true" }).requireSubscription).toBe(true);
    expect(readConfig({ COACH_REQUIRE_SUBSCRIPTION: "TRUE" }).requireSubscription).toBe(false);
    expect(readConfig({ COACH_REQUIRE_SUBSCRIPTION: "1" }).requireSubscription).toBe(false);
  });

  test("APP_STORE_ACCEPT_SANDBOX must be true or false", () => {
    expect(readConfig({ APP_STORE_ACCEPT_SANDBOX: "false" }).acceptSandbox).toBe(false);
    expect(() => readConfig({ APP_STORE_ACCEPT_SANDBOX: "no" })).toThrow();
  });
});

/**
 * A real sandbox transaction, signed by Apple, recorded with
 * `scripts/record-transaction.ts`. Everything above runs against a CA built
 * from our reading of Apple's format; this is the check that doesn't.
 * Skipped until the fixture is recorded.
 */
const REAL = new URL("./fixtures/sandbox-transaction.json", import.meta.url);
describe.skipIf(!existsSync(REAL))("a real sandbox transaction, signed by Apple", () => {
  const recorded = () =>
    JSON.parse(readFileSync(REAL, "utf8")) as { signedTransaction: string; recordedAt: string };

  test("verifies against the pinned Apple Root CA - G3 while it was active", async () => {
    const { signedTransaction } = recorded();
    const payload = JSON.parse(Buffer.from(signedTransaction.split(".")[1] ?? "", "base64url").toString()) as {
      purchaseDate: number;
      expiresDate: number;
    };
    const real = new AppStoreVerifier({
      roots: [APPLE_ROOT_CA_G3_PEM],
      bundleId: "com.jmagic.steady",
      appAppleId: 6826394186,
      products: SUBSCRIPTION_PRODUCTS,
      acceptSandbox: true,
    });
    const during = new Date(payload.expiresDate - 1000);
    expect(await real.verify({ store: "app_store", signedTransaction }, during)).toMatchObject({
      ok: true,
      environment: "sandbox",
      entitledUntil: payload.expiresDate,
    });
    expect(await real.verify({ store: "app_store", signedTransaction }, new Date(payload.expiresDate))).toEqual({
      ok: false,
      reason: "expired",
    });
  });

  test("doesn't verify against a root that isn't Apple's", async () => {
    const { signedTransaction } = recorded();
    expect(await verify(signedTransaction)).toEqual({ ok: false, reason: "signature" });
  });
});
