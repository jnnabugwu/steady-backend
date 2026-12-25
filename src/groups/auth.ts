import { timingSafeEqual } from "node:crypto";
import { sha256, utf8 } from "../attest/bytes.js";
import type { GroupsDeps } from "../deps.js";
import type { ErrorCode } from "../http.js";
import { MemberId } from "./ids.js";
import { getSecretHash, isBanned, markSeen } from "./members.js";

/** Request headers for every groups endpoint except creating a member. */
export const MEMBER_HEADERS = {
  id: "x-steady-member-id",
  secret: "x-steady-member-secret",
} as const;

/** 32 random bytes, base64url without padding. */
const MEMBER_SECRET = /^[A-Za-z0-9_-]{43}$/;

/** What the server keeps of a secret: SHA-256 of its text, as sent. */
export const hashSecret = (secret: string): Uint8Array => sha256(utf8(secret));

/** Compared against when there's no such member, so both cases do the same work. */
const NO_MEMBER = new Uint8Array(32);

export type MemberAuthFailure = "missing_headers" | "bad_headers" | "credentials" | "banned";
export type MemberAuthResult = { ok: true; memberId: MemberId } | { ok: false; code: ErrorCode; reason: MemberAuthFailure; appealCode?: string };

/** Crockford's base 32: no I, L, O or U, so a code survives being read out. */
const APPEAL_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * The code a banned person quotes in an email, like `K7QM-2XRD`: the first 40
 * bits of their secret's hash. The secret can't be worked out from it, and two
 * bans sharing one is about a one in a trillion chance.
 */
export function appealCode(secretHash: Uint8Array): string {
  let bits = 0n;
  for (const byte of secretHash.subarray(0, 5)) bits = (bits << 8n) | BigInt(byte);
  let code = "";
  for (let shift = 35n; shift >= 0n; shift -= 5n) code += APPEAL_ALPHABET[Number((bits >> shift) & 31n)];
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

const failed = (reason: Exclude<MemberAuthFailure, "banned">): MemberAuthResult => ({
  ok: false,
  code: "member_auth_failed",
  reason,
});

/**
 * Who is asking: the member id and secret from the headers, checked against
 * the stored hash. A wrong secret, an id that never existed and a deleted
 * member all fail the same way. Only a banned secret gets its own answer
 * (`member_banned`), and only someone who has that secret can get it.
 */
export async function authenticateMember(request: Request, deps: GroupsDeps): Promise<MemberAuthResult> {
  const id = request.headers.get(MEMBER_HEADERS.id);
  const secret = request.headers.get(MEMBER_HEADERS.secret);
  if (id === null || secret === null) return failed("missing_headers");
  const checked = MemberId.safeParse(id);
  if (!checked.success || !MEMBER_SECRET.test(secret)) return failed("bad_headers");

  const db = deps.groupsDb();
  const memberId = checked.data;
  const stored = await getSecretHash(db, memberId);
  const given = hashSecret(secret);
  const matches = timingSafeEqual(given, stored ?? NO_MEMBER);
  if (stored === null || !matches) {
    // A ban deletes the member, so a banned secret always ends up here.
    if (await isBanned(db, given, deps.now())) {
      return { ok: false, code: "member_banned", reason: "banned", appealCode: appealCode(given) };
    }
    return failed("credentials");
  }
  await markSeen(db, memberId, deps.now());
  return { ok: true, memberId };
}
