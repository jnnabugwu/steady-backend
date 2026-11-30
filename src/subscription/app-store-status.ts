import { AppStoreServerAPIClient, Environment } from "@apple/app-store-server-library";
import type { StatusAnswer, SubscriptionStatusSource, VerifiedSubscription } from "./subscription.js";

/**
 * Apple's current status for a subscription, from the App Store Server API's
 * Get All Subscription Statuses, with the In-App Purchase key. This is what
 * catches a refund: a signed transaction stays valid until its `expiresDate`,
 * but Apple's status turns `revoked` as soon as the refund goes through.
 *
 * Statuses: 1 active and 4 billing grace period count; 2 expired, 3 billing
 * retry and 5 revoked don't. Any failure (network, timeout, an error status,
 * a reply without the subscription) is `unknown`, and the caller lets the
 * request through on the signed transaction alone.
 */

/** How long a status request may take before it's `unknown`. */
export const STATUS_TIMEOUT_MS = 3_000;

export interface InAppPurchaseKey {
  /** The `.p8` text, `BEGIN`/`END PRIVATE KEY` lines included. */
  privateKey: string;
  keyId: string;
  issuerId: string;
}

const ENTITLED = new Set([1, 4]);
const NOT_ENTITLED = new Set([2, 3, 5]);

/**
 * Apple's client, sending through the runtime's `fetch` with a timeout (the
 * library's own `node-fetch` call has none), which also lets tests stub it.
 */
class TimedClient extends AppStoreServerAPIClient {
  constructor(
    key: InAppPurchaseKey,
    bundleId: string,
    environment: Environment,
    private readonly base: string,
  ) {
    super(key.privateKey, key.keyId, key.issuerId, bundleId, environment);
  }

  protected override makeFetchRequest(
    path: string,
    parsedQueryParameters: URLSearchParams,
    method: string,
    requestBody: string | Buffer | undefined,
    headers: Record<string, string>,
  ) {
    const query = parsedQueryParameters.toString();
    return fetch(`${this.base}${path}${query === "" ? "" : `?${query}`}`, {
      method,
      headers,
      ...(requestBody === undefined ? {} : { body: typeof requestBody === "string" ? requestBody : new Uint8Array(requestBody) }),
      signal: AbortSignal.timeout(STATUS_TIMEOUT_MS),
    }) as unknown as ReturnType<AppStoreServerAPIClient["makeFetchRequest"]>;
  }
}

export const APP_STORE_API = {
  production: "https://api.storekit.apple.com",
  sandbox: "https://api.storekit-sandbox.itunes.apple.com",
} as const;

export class AppStoreStatusSource implements SubscriptionStatusSource {
  private readonly clients = new Map<VerifiedSubscription["environment"], TimedClient>();

  constructor(
    private readonly key: InAppPurchaseKey,
    private readonly bundleId: string,
  ) {}

  private client(environment: VerifiedSubscription["environment"]): TimedClient {
    let client = this.clients.get(environment);
    if (client === undefined) {
      client =
        environment === "production"
          ? new TimedClient(this.key, this.bundleId, Environment.PRODUCTION, APP_STORE_API.production)
          : new TimedClient(this.key, this.bundleId, Environment.SANDBOX, APP_STORE_API.sandbox);
      this.clients.set(environment, client);
    }
    return client;
  }

  async status(subscription: VerifiedSubscription): Promise<StatusAnswer> {
    try {
      const response = await this.client(subscription.environment).getAllSubscriptionStatuses(
        subscription.storeSubscriptionId,
      );
      return statusFrom(response.data ?? [], subscription.storeSubscriptionId);
    } catch {
      return "unknown";
    }
  }
}

/** The subscription's status from a Get All Subscription Statuses reply's `data`. */
export function statusFrom(
  groups: readonly { lastTransactions?: readonly { status?: number; originalTransactionId?: string }[] }[],
  originalTransactionId: string,
): StatusAnswer {
  const item = groups
    .flatMap((group) => group.lastTransactions ?? [])
    .find((t) => t.originalTransactionId === originalTransactionId);
  if (item?.status === undefined) return "unknown";
  if (ENTITLED.has(item.status)) return "entitled";
  if (NOT_ENTITLED.has(item.status)) return "not_entitled";
  return "unknown";
}
