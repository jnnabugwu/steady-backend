/**
 * Records a real sandbox transaction, signed by Apple, and Apple's status
 * reply for it, as test fixtures:
 * - `test/fixtures/sandbox-transaction.json`: `test/app-store.test.ts`
 *   verifies it against the pinned Apple Root CA - G3, which is the check our
 *   own test CA can't make (it only encodes our reading of Apple's format).
 * - `test/fixtures/sandbox-status.json`: the Get All Subscription Statuses
 *   reply, which `test/subscription-status.test.ts` reads the way the daily
 *   recheck does.
 *
 * Asks Apple's App Store Server API (Get All Subscription Statuses, sandbox)
 * for the subscription that `<transaction-id>` belongs to, with the
 * In-App Purchase key. Read-only: it changes nothing at Apple.
 *
 *   APPLE_IAP_PRIVATE_KEY_PATH=~/path/to/SubscriptionKey_XXXX.p8 \
 *   APPLE_IAP_KEY_ID=XXXXXXXXXX APPLE_IAP_ISSUER_ID=<uuid> \
 *   npx tsx scripts/record-transaction.ts <transaction-id>
 *
 * The transaction id: RevenueCat → Customers, with "View sandbox data" on →
 * the TestFlight purchase → its store transaction id. Any transaction of the
 * subscription works; Apple answers with the latest one.
 *
 * The key never leaves this machine and isn't written anywhere. The fixture
 * holds only what Apple signed: transaction and product ids, dates, the
 * environment and Apple's certificate chain. Nothing about the person.
 */

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { AppStoreServerAPIClient, Environment } from "@apple/app-store-server-library";
import { SUBSCRIPTION_PRODUCTS } from "../src/config.js";
import { APPLE_ROOT_CA_G3_PEM } from "../src/subscription/apple-root.js";
import { AppStoreVerifier } from "../src/subscription/app-store.js";

const BUNDLE_ID = "com.jmagic.steady";
const OUT = new URL("../test/fixtures/sandbox-transaction.json", import.meta.url);
const STATUS_OUT = new URL("../test/fixtures/sandbox-status.json", import.meta.url);

const [transactionId] = process.argv.slice(2);
const keyPath = process.env.APPLE_IAP_PRIVATE_KEY_PATH?.replace(/^~(?=\/)/, homedir());
const keyText = process.env.APPLE_IAP_PRIVATE_KEY;
const keyId = process.env.APPLE_IAP_KEY_ID;
const issuerId = process.env.APPLE_IAP_ISSUER_ID;
if (transactionId === undefined || (keyPath === undefined && keyText === undefined) || !keyId || !issuerId) {
  console.error(
    "usage: APPLE_IAP_PRIVATE_KEY_PATH=<.p8> APPLE_IAP_KEY_ID=... APPLE_IAP_ISSUER_ID=... npx tsx scripts/record-transaction.ts <transaction-id>",
  );
  process.exit(2);
}

const privateKey = keyText ?? readFileSync(keyPath as string, "utf8");
const client = new AppStoreServerAPIClient(privateKey, keyId, issuerId, BUNDLE_ID, Environment.SANDBOX);
const statuses = await client.getAllSubscriptionStatuses(transactionId);
const signedTransaction = (statuses.data ?? [])
  .flatMap((group) => group.lastTransactions ?? [])
  .map((item) => item.signedTransactionInfo)
  .find((jws): jws is string => typeof jws === "string");
if (signedTransaction === undefined) {
  console.error("Apple returned no signed transaction for that id.");
  process.exit(1);
}

const payload = JSON.parse(Buffer.from(signedTransaction.split(".")[1] ?? "", "base64url").toString("utf8")) as {
  originalTransactionId?: string;
  productId?: string;
  environment?: string;
  expiresDate?: number;
};
console.log(`product ${payload.productId}, ${payload.environment}, expires ${new Date(payload.expiresDate ?? 0).toISOString()}`);

// The same check the proxy makes, as of just before it expired.
const verifier = new AppStoreVerifier({
  roots: [APPLE_ROOT_CA_G3_PEM],
  bundleId: BUNDLE_ID,
  appAppleId: 6826394186,
  products: SUBSCRIPTION_PRODUCTS,
  acceptSandbox: true,
});
const check = await verifier.verify({ store: "app_store", signedTransaction }, new Date((payload.expiresDate ?? 0) - 1000));
console.log(`proxy's check: ${check.ok ? "verified" : `failed (${check.reason})`}`);
if (!check.ok) {
  // A fixture the proxy wouldn't accept would make the test that reads it fail for the
  // wrong reason. Nothing is written; the previous fixture, if any, stays.
  console.error("Not writing the fixture: the proxy's check didn't pass.");
  process.exit(1);
}

mkdirSync(new URL(".", OUT), { recursive: true });
writeFileSync(OUT, `${JSON.stringify({ signedTransaction, recordedAt: new Date().toISOString() }, null, 2)}\n`);
console.log(`wrote ${OUT.pathname}`);
writeFileSync(
  STATUS_OUT,
  `${JSON.stringify({ originalTransactionId: payload.originalTransactionId, response: statuses, recordedAt: new Date().toISOString() }, null, 2)}\n`,
);
console.log(`wrote ${STATUS_OUT.pathname}`);
