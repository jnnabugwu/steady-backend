import { readFileSync } from "node:fs";
import { readConfig } from "../src/config.js";
import { ApnsPusher, PUSH_ENVIRONMENTS } from "../src/groups/apns.js";

/**
 * `npm run check:push-key -- <AuthKey.p8> <key id>`: asks Apple whether it
 * accepts the key, before it goes into Vercel. It sends to a made-up device,
 * so nobody gets anything: with a good key Apple's complaint is about the device.
 */
const [path, keyId] = process.argv.slice(2);
if (path === undefined || keyId === undefined) {
  console.error("npm run check:push-key -- <path to AuthKey_XXXXXXXXXX.p8> <key id>");
  process.exit(1);
}
const { apnsKey, bundleId } = readConfig({ APNS_KEY: readFileSync(path, "utf8"), APNS_KEY_ID: keyId });
if (apnsKey === undefined) throw new Error("the key file or the key id is empty");
const pusher = new ApnsPusher(apnsKey, bundleId);
for (const environment of PUSH_ENVIRONMENTS) {
  const result = await pusher.send({ token: "0".repeat(64), environment, payload: { aps: { alert: "check" } }, quiet: true, expiresAt: new Date(0) }, new Date());
  const works = result.kind === "gone";
  if (!works) process.exitCode = 1;
  console.log(`${environment}: ${works ? "Apple accepts this key" : `no: ${"reason" in result ? result.reason : result.kind}`}`);
}
