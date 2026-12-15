import "reflect-metadata"; // @peculiar/x509 (dev only) needs it
import { createPrivateKey, sign, webcrypto } from "node:crypto";
import * as x509 from "@peculiar/x509";
import { TEST_NOW } from "./harness.js";

/**
 * Signs StoreKit 2 transactions (JWS) the way the App Store does, under a
 * test CA generated here: a P-384 root, an intermediate carrying Apple's
 * WWDR marker extension, and a P-256 leaf carrying the App Store receipt
 * signing marker, which Apple's verifier requires. Production code still
 * pins Apple Root CA - G3: tests inject `rootPem`.
 *
 * This encodes our reading of Apple's format. `test/fixtures/` holds a real
 * sandbox transaction for the check that doesn't (see app-store.test.ts).
 */

x509.cryptoProvider.set(webcrypto as unknown as Crypto);

const subtle = webcrypto.subtle;
const dayMs = 24 * 60 * 60 * 1000;

/** Apple's marker extensions (the verifier checks they're present). */
const LEAF_MARKER_OID = "1.2.840.113635.100.6.11.1";
const INTERMEDIATE_MARKER_OID = "1.2.840.113635.100.6.2.1";
/** DER NULL, the markers' value. */
const DER_NULL = new Uint8Array([0x05, 0x00]);

export const TEST_BUNDLE_ID = "com.jmagic.steady";

export interface TransactionFields {
  originalTransactionId?: string;
  transactionId?: string;
  bundleId?: string;
  productId?: string;
  type?: string;
  environment?: string;
  purchaseDate?: number;
  expiresDate?: number;
  revocationDate?: number;
  signedDate?: number;
}

export interface AppStoreFixture {
  rootPem: string;
  /** A signed `AppTransaction`: a sandbox (TestFlight) install unless overridden. */
  appTransaction(fields?: Record<string, unknown>, options?: { signer?: AppStoreFixture }): Promise<string>;
  /** A signed transaction: an active monthly sandbox subscription unless overridden. */
  transaction(fields?: TransactionFields, options?: { signer?: AppStoreFixture; omitLeafMarker?: boolean }): Promise<string>;
  /**
   * Internal: the chain, so another fixture can sign with it. `leafWithoutMarker` is the
   * same leaf key certified by the same intermediate, without Apple's leaf marker, so
   * `signer` and `omitLeafMarker` compose.
   */
  chain: {
    leafKey: CryptoKey;
    leaf: x509.X509Certificate;
    leafWithoutMarker: x509.X509Certificate;
    intermediate: x509.X509Certificate;
    root: x509.X509Certificate;
    intermediateKeys: CryptoKeyPair;
  };
}

const b64url = (bytes: Uint8Array | string) => Buffer.from(bytes).toString("base64url");
const b64 = (cert: x509.X509Certificate) => Buffer.from(cert.rawData).toString("base64");

export async function createAppStoreFixture(): Promise<AppStoreFixture> {
  const notBefore = new Date(TEST_NOW.getTime() - 365 * dayMs);
  const notAfter = new Date(TEST_NOW.getTime() + 365 * dayMs);

  const rootKeys = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-384" }, true, ["sign", "verify"]);
  const root = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: "01",
    name: "CN=Test Apple Root CA - G3, O=Steady Tests",
    notBefore,
    notAfter,
    keys: rootKeys,
    signingAlgorithm: { name: "ECDSA", hash: "SHA-384" },
    extensions: [new x509.BasicConstraintsExtension(true, undefined, true)],
  });

  const intermediateKeys = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-384" }, true, ["sign", "verify"]);
  const intermediate = await x509.X509CertificateGenerator.create({
    serialNumber: "02",
    subject: "CN=Test Apple WWDR CA G6, O=Steady Tests",
    issuer: root.subject,
    notBefore,
    notAfter,
    publicKey: intermediateKeys.publicKey,
    signingKey: rootKeys.privateKey,
    signingAlgorithm: { name: "ECDSA", hash: "SHA-384" },
    extensions: [
      new x509.BasicConstraintsExtension(true, 0, true),
      new x509.Extension(INTERMEDIATE_MARKER_OID, false, DER_NULL),
    ],
  });

  const leafKeys = await subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const makeLeaf = (markers: boolean) =>
    x509.X509CertificateGenerator.create({
      serialNumber: "03",
      subject: "CN=Test Prod ECC Mac App Store and iTunes Store Receipt Signing, O=Steady Tests",
      issuer: intermediate.subject,
      notBefore,
      notAfter,
      publicKey: leafKeys.publicKey,
      signingKey: intermediateKeys.privateKey,
      signingAlgorithm: { name: "ECDSA", hash: "SHA-384" },
      extensions: markers ? [new x509.Extension(LEAF_MARKER_OID, false, DER_NULL)] : [],
    });
  const leaf = await makeLeaf(true);
  const leafWithoutMarker = await makeLeaf(false);

  const jws = async (payload: Record<string, unknown>, chain: AppStoreFixture["chain"], signingLeaf: x509.X509Certificate) => {
    const header = { alg: "ES256", x5c: [b64(signingLeaf), b64(chain.intermediate), b64(chain.root)] };
    const signingInput = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
    const key = createPrivateKey({
      key: Buffer.from(await subtle.exportKey("pkcs8", chain.leafKey)),
      format: "der",
      type: "pkcs8",
    });
    // JWS ES256 signatures are raw r ‖ s, not DER.
    const signature = sign("sha256", Buffer.from(signingInput), { key, dsaEncoding: "ieee-p1363" });
    return `${signingInput}.${b64url(signature)}`;
  };

  const fixture: AppStoreFixture = {
    rootPem: root.toString("pem"),
    chain: { leafKey: leafKeys.privateKey, leaf, leafWithoutMarker, intermediate, root, intermediateKeys },

    async transaction(fields = {}, options = {}) {
      const chain = options.signer?.chain ?? fixture.chain;
      // From the signing chain, so the certificate always matches the signing key.
      const signingLeaf = options.omitLeafMarker ? chain.leafWithoutMarker : chain.leaf;
      const now = TEST_NOW.getTime();
      const payload = {
        transactionId: "2000000999000002",
        originalTransactionId: "2000000999000001",
        webOrderLineItemId: "2000000099000001",
        bundleId: TEST_BUNDLE_ID,
        productId: "steady_monthly",
        subscriptionGroupIdentifier: "21800000",
        purchaseDate: now - dayMs,
        originalPurchaseDate: now - dayMs,
        expiresDate: now + 6 * dayMs,
        quantity: 1,
        type: "Auto-Renewable Subscription",
        inAppOwnershipType: "PURCHASED",
        signedDate: now - 60_000,
        environment: "Sandbox",
        transactionReason: "PURCHASE",
        storefront: "USA",
        storefrontId: "143441",
        offerType: 1,
        ...fields,
      };
      return jws(payload, chain, signingLeaf);
    },

    async appTransaction(fields = {}, options = {}) {
      const chain = options.signer?.chain ?? fixture.chain;
      const now = TEST_NOW.getTime();
      const payload = {
        receiptType: "Sandbox",
        bundleId: TEST_BUNDLE_ID,
        applicationVersion: "42",
        originalApplicationVersion: "1.0",
        receiptCreationDate: now - 60_000,
        originalPurchaseDate: now - dayMs,
        ...fields,
      };
      return jws(payload, chain, chain.leaf);
    },
  };
  return fixture;
}
