/**
 * The rules for a name other people see (App Store 1.2: a filter on
 * user-generated content). Basic on purpose: reporting and removal catch what
 * a word list can't.
 */

/** Longest member name, in Unicode code points. `members.name` checks it too. */
export const MEMBER_NAME_MAX = 24;
/** Longest group name. `groups.name` checks it too. */
export const GROUP_NAME_MAX = 40;

export type NameFailure = "name_empty" | "name_too_long" | "name_characters" | "name_blocked";
export type NameResult = { ok: true; name: string } | { ok: false; reason: NameFailure };

/**
 * Control and invisible formatting characters (text-direction overrides, zero-width
 * spaces), line separators, private-use characters and broken surrogates.
 * Two joiners are allowed: emoji and some scripts need them.
 */
const FORBIDDEN = /(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Co}\p{Cs}]/u;

/** Characters that show nothing on their own (the last is the blank Braille cell). */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\u2800]/gu;
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;

/** Blocked wherever they appear, inside a longer word too. */
const BLOCKED_ANYWHERE = ["fuck", "nigger", "nigga", "faggot", "asshole", "bitch", "retard", "hitler", "pedophile", "paedophile"];

/**
 * Blocked only as a whole word (or its plural), because they turn up inside
 * real names: Lakshit, Matsushita, Scunthorpe. Words that are themselves
 * names (Dick, Kike, Porn) are left out.
 */
const BLOCKED_WORDS = new Set([
  "shit", "cunt", "fag", "slut", "whore", "twat", "wanker", "pussy", "penis", "vagina", "cum",
  "nazi", "rape", "rapist", "pedo", "paedo", "paki", "spic", "chink", "gook", "coon", "wetback", "tranny", "kkk",
]);

const LOOKALIKES: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", $: "s", "!": "i" };

function isBlocked(name: string): boolean {
  const plain = name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(INVISIBLE, "")
    .toLowerCase()
    .replace(/[013457@$!]/g, (character) => LOOKALIKES[character] ?? character);
  let words = plain.split(/[^\p{L}]+/u).filter((word) => word !== "");
  // "f u c k", "f.u.c.k"
  if (words.every((word) => word.length === 1)) words = [words.join("")];
  return words.some(
    (word) =>
      BLOCKED_WORDS.has(word) ||
      BLOCKED_WORDS.has(word.replace(/s$/, "")) ||
      BLOCKED_ANYWHERE.some((blocked) => word.includes(blocked)),
  );
}

/** Trims `raw` and checks it against the rules. The result is what to store. */
export function checkName(raw: string, maxLength: number = MEMBER_NAME_MAX): NameResult {
  const name = raw.normalize("NFC").trim();
  if (name === "") return { ok: false, reason: "name_empty" };
  if ([...name].length > maxLength) return { ok: false, reason: "name_too_long" };
  if (FORBIDDEN.test(name)) return { ok: false, reason: "name_characters" };
  if (!VISIBLE.test(name.replace(INVISIBLE, ""))) return { ok: false, reason: "name_empty" };
  if (isBlocked(name)) return { ok: false, reason: "name_blocked" };
  return { ok: true, name };
}
