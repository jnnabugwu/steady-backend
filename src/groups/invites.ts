import { createHmac } from "node:crypto";
import type { Queryable } from "./db.js";
import type { GroupId } from "./ids.js";
import { INVITE_DAYS } from "./limits.js";

/**
 * Invite codes: 8 characters, never stored or logged. The database keeps a
 * keyed hash, so a copy of it isn't enough to work the codes out.
 */

/** No 0 O, 1 I L, 2 Z, 5 S, 8 B or U V pair: characters people mix up. */
const ALPHABET = "34679ACDEFGHJKMNPQRTVWXY";
const CODE_LENGTH = 8;
const CODE = new RegExp(`^[${ALPHABET}]{${CODE_LENGTH}}$`);
/** Bytes from here up would make the first characters likelier. */
const FAIR_BYTES = 256 - (256 % ALPHABET.length);

export function newInviteCode(randomBytes: (size: number) => Uint8Array): string {
  let code = "";
  while (code.length < CODE_LENGTH) {
    for (const byte of randomBytes(16)) {
      if (byte < FAIR_BYTES && code.length < CODE_LENGTH) code += ALPHABET[byte % ALPHABET.length];
    }
  }
  return code;
}

/** What someone typed or pasted, as the code it means: any case, with or without dashes and spaces. `null` if it can't be one. */
export function readInviteCode(typed: string): string | null {
  const code = typed.replace(/[\s\p{Pd}]/gu, "").toUpperCase();
  return CODE.test(code) ? code : null;
}

const keyed = (key: string, use: string, value: string): Buffer => createHmac("sha256", key).update(`${use}:${value}`).digest();

export const hashInviteCode = (key: string, code: string): Buffer => keyed(key, "invite", code);

/** An address for counting guesses: scrambled, and different every day. */
export const hashAddress = (key: string, address: string, day: string): string => keyed(key, `address:${day}`, address).toString("base64url");

/** Makes the group's invite, in place of any it had. */
export async function putInvite(db: Queryable, groupId: GroupId, codeHash: Buffer, now: Date): Promise<Date> {
  const expiresAt = new Date(now.getTime() + INVITE_DAYS * 24 * 60 * 60 * 1000);
  await db.query(
    `insert into invites (group_id, code_hash, created_at, expires_at) values ($1, $2, $3, $4)
     on conflict (group_id) do update
     set code_hash = excluded.code_hash, created_at = excluded.created_at, expires_at = excluded.expires_at`,
    [groupId, codeHash, now, expiresAt],
  );
  return expiresAt;
}

export async function deleteInvite(db: Queryable, groupId: GroupId): Promise<void> {
  await db.query("delete from invites where group_id = $1", [groupId]);
}

/** The group a code opens now, or `null` if it's wrong, expired or turned off. */
export async function findInvite(db: Queryable, codeHash: Buffer, now: Date): Promise<GroupId | null> {
  const { rows } = await db.query<{ group_id: GroupId }>("select group_id from invites where code_hash = $1 and expires_at > $2", [codeHash, now]);
  return rows[0]?.group_id ?? null;
}
