import { timingSafeEqual } from "node:crypto";
import { sha256, utf8 } from "../attest/bytes.js";
import type { Deps } from "../deps.js";
import type { ErrorCode } from "../http.js";
import { getSecretHash, isBanned, markSeen } from "./members.js";

/** Request headers for every groups endpoint except creating a member. */
export const MEMBER_HEADERS = {
  id: "x-steady-member-id",
  secret: "x-steady-member-secret",
} as const;

const MEMBER_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** 32 random bytes, base64url without padding. */
const MEMBER_SECRET = /^[A-Za-z0-9_-]{43}$/;

/** What the server keeps of a secret: SHA-256 of its text, as sent. */
export const hashSecret = (secret: string): Uint8Array => sha256(utf8(secret));

/** Compared against when there's no such member, so both cases do the same work. */
const NO_MEMBER = new Uint8Array(32);

export type MemberAuthFailure = "missing_headers" | "bad_headers" | "credentials" | "banned";
export type MemberAuthResult = { ok: true; memberId: string } | { ok: false; code: ErrorCode; reason: MemberAuthFailure };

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
export async function authenticateMember(request: Request, deps: Deps): Promise<MemberAuthResult> {
  const id = request.headers.get(MEMBER_HEADERS.id);
  const secret = request.headers.get(MEMBER_HEADERS.secret);
  if (id === null || secret === null) return failed("missing_headers");
  if (!MEMBER_ID.test(id) || !MEMBER_SECRET.test(secret)) return failed("bad_headers");

  const db = deps.groupsDb();
  const memberId = id.toLowerCase();
  const stored = await getSecretHash(db, memberId);
  const given = hashSecret(secret);
  const matches = timingSafeEqual(given, stored ?? NO_MEMBER);
  if (stored === null || !matches) {
    // A ban deletes the member, so a banned secret always ends up here.
    if (await isBanned(db, given, deps.now())) return { ok: false, code: "member_banned", reason: "banned" };
    return failed("credentials");
  }
  await markSeen(db, memberId, deps.now());
  return { ok: true, memberId };
}
