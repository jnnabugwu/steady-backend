import { X509Certificate } from "node:crypto";
import {
  Environment,
  SignedDataVerifier,
  VerificationException,
  VerificationStatus,
  type JWSTransactionDecodedPayload,
} from "@apple/app-store-server-library";
import type { SubscriptionCheck, SubscriptionProof, SubscriptionVerifier } from "./subscription.js";

/**
 * Verifies a StoreKit 2 signed transaction (the JWS the app reads from
 * `Transaction.currentEntitlements`) with Apple's own library: the chain up
 * to Apple Root CA - G3, the signature, the bundle id and the environment.
 * Then the coach's own checks: one of its products, an auto-renewable
 * subscription, not revoked, not expired.
 *
 * Offline: the chain's dates are checked against the transaction's
 * `signedDate`, and nothing is fetched (no OCSP). A JWS stays valid until its
 * `expiresDate`, so a refund before then is caught by the daily status
 * recheck, not here.
 */

export interface AppStoreOptions {
  /** Trusted roots, PEM. Production: Apple Root CA - G3 only. */
  roots: readonly string[];
  bundleId: string;
  /** The app's App Store id, required by Apple's Production verifier. */
  appAppleId: number;
  /** Product ids that unlock the coach. */
  products: readonly string[];
  /** Whether sandbox purchases count. True in production too: App Review and TestFlight buy in sandbox. */
  acceptSandbox: boolean;
}

/** The environments a signed transaction can claim. Xcode's local ones aren't signed by Apple. */
const APPLE_ENVIRONMENTS = { Production: Environment.PRODUCTION, Sandbox: Environment.SANDBOX } as const;

/**
 * The payload's `environment`, read without verifying, only to pick which
 * verifier to run. The verifier then checks the signed payload says the same.
 */
function claimedEnvironment(jws: string): string | null {
  const parts = jws.split(".");
  if (parts.length !== 3 || parts[1] === undefined) return null;
  try {
    const payload: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (typeof payload !== "object" || payload === null) return null;
    const environment = (payload as Record<string, unknown>).environment;
    return typeof environment === "string" ? environment : null;
  } catch {
    return null;
  }
}

export class AppStoreVerifier implements SubscriptionVerifier {
  private readonly verifiers: Map<string, SignedDataVerifier>;

  constructor(private readonly options: AppStoreOptions) {
    const roots = options.roots.map((pem) => new X509Certificate(pem).raw);
    this.verifiers = new Map([
      ["Production", new SignedDataVerifier(roots, false, Environment.PRODUCTION, options.bundleId, options.appAppleId)],
      ["Sandbox", new SignedDataVerifier(roots, false, Environment.SANDBOX, options.bundleId)],
    ]);
  }

  /**
   * Whether `signedAppTransaction` (StoreKit's `AppTransaction`) is Apple's,
   * for this app, from a sandbox install: TestFlight or App Review, which
   * nothing in it tells apart. A production or Xcode one is never.
   */
  async isSandboxInstall(signedAppTransaction: string): Promise<boolean> {
    const verifier = this.verifiers.get("Sandbox");
    if (!this.options.acceptSandbox || verifier === undefined) return false;
    try {
      await verifier.verifyAndDecodeAppTransaction(signedAppTransaction);
      return true;
    } catch {
      return false;
    }
  }

  async verify(proof: SubscriptionProof, now: Date): Promise<SubscriptionCheck> {
    const environment = claimedEnvironment(proof.signedTransaction);
    if (environment === null) return { ok: false, reason: "malformed" };
    if (!(environment in APPLE_ENVIRONMENTS)) return { ok: false, reason: "environment" };
    if (environment === "Sandbox" && !this.options.acceptSandbox) return { ok: false, reason: "environment" };
    const verifier = this.verifiers.get(environment);
    if (verifier === undefined) return { ok: false, reason: "environment" };

    let transaction: JWSTransactionDecodedPayload;
    try {
      transaction = await verifier.verifyAndDecodeTransaction(proof.signedTransaction);
    } catch (error) {
      if (!(error instanceof VerificationException)) return { ok: false, reason: "signature" };
      switch (error.status) {
        case VerificationStatus.INVALID_APP_IDENTIFIER:
          return { ok: false, reason: "app" };
        case VerificationStatus.INVALID_ENVIRONMENT:
          return { ok: false, reason: "environment" };
        case VerificationStatus.FAILURE:
          return { ok: false, reason: "malformed" };
        default:
          return { ok: false, reason: "signature" };
      }
    }

    const { originalTransactionId, productId, type, expiresDate, revocationDate } = transaction;
    if (typeof originalTransactionId !== "string" || originalTransactionId === "") return { ok: false, reason: "malformed" };
    if (type !== "Auto-Renewable Subscription" || productId === undefined || !this.options.products.includes(productId)) {
      return { ok: false, reason: "product" };
    }
    if (revocationDate !== undefined) return { ok: false, reason: "revoked" };
    if (typeof expiresDate !== "number" || expiresDate <= now.getTime()) return { ok: false, reason: "expired" };

    const sandbox = environment === "Sandbox";
    return {
      ok: true,
      // Sandbox and production transaction ids are separate number spaces.
      id: `app_store:${sandbox ? "sandbox" : "production"}:${originalTransactionId}`,
      storeSubscriptionId: originalTransactionId,
      transactionId: transaction.transactionId ?? originalTransactionId,
      entitledUntil: expiresDate,
      environment: sandbox ? "sandbox" : "production",
    };
  }
}
