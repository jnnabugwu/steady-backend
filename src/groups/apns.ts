import { createPrivateKey, sign, type KeyObject } from "node:crypto";
import { connect } from "node:http2";
import { ConfigError } from "../config.js";

/**
 * Apple's push service, over HTTP/2 with a signed token. Apple's docs:
 * "Establishing a token-based connection to APNs", "Sending notification
 * requests to APNs" and "Handling notification responses from APNs".
 */

export const PUSH_ENVIRONMENTS = ["sandbox", "production"] as const;
export type PushEnvironment = (typeof PUSH_ENVIRONMENTS)[number];

export interface Push {
  token: string;
  environment: PushEnvironment;
  payload: object;
  /** Apple may hold a quiet one back to save power. */
  quiet: boolean;
  /** When Apple stops trying. */
  expiresAt: Date;
}

/**
 * `gone`: this token won't work again. `refused`: Apple said no. `unknown`: no
 * answer, so it may have arrived. `reason` is safe to log.
 */
export type PushResult = { kind: "sent" } | { kind: "gone" } | { kind: "refused"; reason: string } | { kind: "unknown"; reason: string };

export interface Pusher {
  /** Never throws because of Apple or the network. */
  send(push: Push, now: Date): Promise<PushResult>;
}

export interface ApnsKey {
  /** The `.p8` file, in base64 or as it is. */
  key: string;
  keyId: string;
  teamId: string;
}

const HOSTS: Record<PushEnvironment, string> = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};

/** Someone is waiting for their wave to go through. */
const TIMEOUT_MS = 3_000;
/** Apple wants a token used for 20 to 60 minutes. */
const TOKEN_MS = 45 * 60 * 1000;

const base64Url = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

function readKey(text: string): KeyObject {
  const pem = text.includes("-----BEGIN") ? text.replaceAll("\\n", "\n") : Buffer.from(text, "base64").toString("utf8");
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyDetails?.namedCurve === "prime256v1") return key;
  } catch {
    // Below, without the error: it can say something about the key.
  }
  throw new ConfigError("APNS_KEY isn't an Apple push key");
}

export class ApnsPusher implements Pusher {
  private readonly key: KeyObject;
  private token: { value: string; madeAt: number } | undefined;

  constructor(
    private readonly apnsKey: ApnsKey,
    private readonly topic: string,
    private readonly hosts: Record<PushEnvironment, string> = HOSTS,
    private readonly timeoutMs: number = TIMEOUT_MS,
  ) {
    this.key = readKey(apnsKey.key);
  }

  async send({ token, environment, payload, quiet, expiresAt }: Push, now: Date): Promise<PushResult> {
    let answer: { status: number; body: string };
    try {
      answer = await this.post(this.hosts[environment], JSON.stringify(payload), {
        ":method": "POST",
        ":path": `/3/device/${token}`,
        authorization: `bearer ${this.providerToken(now)}`,
        "apns-topic": this.topic,
        "apns-push-type": "alert",
        "apns-priority": quiet ? "5" : "10",
        "apns-expiration": String(Math.floor(expiresAt.getTime() / 1000)),
      });
    } catch {
      return { kind: "unknown", reason: "apns_no_answer" };
    }
    if (answer.status === 200) return { kind: "sent" };
    const reason = readReason(answer.body);
    // DeviceTokenNotForTopic isn't here: a wrong bundle id on our side would delete everyone's.
    if (answer.status === 410 || reason === "BadDeviceToken") return { kind: "gone" };
    if (reason === "ExpiredProviderToken") this.token = undefined;
    return { kind: "refused", reason: `apns_${answer.status}_${reason}` };
  }

  /** The signed token, reused: Apple refuses new ones made too often. */
  private providerToken(now: Date): string {
    if (this.token !== undefined && now.getTime() - this.token.madeAt < TOKEN_MS) return this.token.value;
    const claims = { iss: this.apnsKey.teamId, iat: Math.floor(now.getTime() / 1000) };
    const unsigned = `${base64Url({ alg: "ES256", kid: this.apnsKey.keyId })}.${base64Url(claims)}`;
    const signature = sign("sha256", Buffer.from(unsigned), { key: this.key, dsaEncoding: "ieee-p1363" }).toString("base64url");
    this.token = { value: `${unsigned}.${signature}`, madeAt: now.getTime() };
    return this.token.value;
  }

  /** A connection each: waves are rare, and an idle one wouldn't outlive the function's pauses. */
  private post(host: string, body: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const session = connect(host);
      const finish = (settle: () => void) => {
        clearTimeout(timer);
        session.destroy();
        settle();
      };
      const fail = () => finish(() => reject(new Error("no answer from APNs")));
      const timer = setTimeout(fail, this.timeoutMs);
      session.on("error", fail);
      session.on("goaway", fail);
      const request = session.request(headers);
      let status = 0;
      let text = "";
      request.setEncoding("utf8");
      request.on("response", (response) => (status = response[":status"] ?? 0));
      request.on("data", (chunk: string) => (text += chunk));
      request.on("error", fail);
      request.on("end", () => (status === 0 ? fail() : finish(() => resolve({ status, body: text }))));
      request.end(body);
    });
  }
}

/** Apple's reason, if it looks like one of theirs (`BadTopic`). */
function readReason(body: string): string {
  try {
    const { reason } = JSON.parse(body) as { reason?: unknown };
    if (typeof reason === "string" && /^[A-Za-z]{1,40}$/.test(reason)) return reason;
  } catch {
    // Not JSON.
  }
  return "other";
}
