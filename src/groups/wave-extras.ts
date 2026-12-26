/**
 * What can go with a wave: one line or one sticker, picked from these lists
 * and never typed (steady docs/technical_decisions.md, "Groups: a line or a
 * sticker with a wave"). The app has the same ids.
 *
 * To add one, add it here and deploy before an app that sends it ships. Never
 * change or reuse an id: apps on people's phones know it.
 */

/** The words, for the notification. The app shows its own copy. */
const LINES = {
  "line.thinking-of-you": "Thinking of you",
  "line.rooting-for-you": "Rooting for you",
  "line.glad-youre-here": "Glad you’re here",
  "line.weve-got-this": "We’ve got this",
  "line.one-day-at-a-time": "One day at a time",
  "line.take-it-gently": "Take it gently",
  "line.hope-todays-good": "Hope today’s a good one",
  "line.thank-you": "Thank you",
} as const;

const STICKERS = [
  // Better together: everyone in a group has these.
  "sticker.stargazing",
  "sticker.room-for-two",
  "sticker.high-five",
  "sticker.gym-buddies",
  "sticker.run-with-me",
  "sticker.building-together",
  "sticker.hop-on",
  "sticker.whole-crew",
  "sticker.cozy-for-two",
  "sticker.dance-with-me",
  // Unlocked, one every seven stones. The app decides who has which: the
  // server isn't told, and doesn't check.
  "sticker.hi-there",
  "sticker.gym-time",
  "sticker.cat-nap",
  "sticker.thank-you",
  "sticker.going-for-a-run",
  "sticker.sending-a-hug",
  "sticker.water-break",
  "sticker.here-for-you",
  "sticker.stretch-it-out",
  "sticker.swim-day",
  // Once, for the first week with a stone every day.
  "sticker.full-cairn",
  // The cozy pack (steady#475): unlocked after the ten above, the same way.
  "sticker.cozy",
  "sticker.snow-day",
  "sticker.blanket-day",
  "sticker.tea-time",
  "sticker.campfire",
] as const;

export type WaveExtra = keyof typeof LINES | (typeof STICKERS)[number];

export const WAVE_EXTRAS = [...(Object.keys(LINES) as (keyof typeof LINES)[]), ...STICKERS] as const;

/** What the notification says under "Maya waved at you". */
export function waveBody(sentWith: WaveExtra | null): string {
  if (sentWith === null) return "Tap to see your group's week.";
  return sentWith in LINES ? `“${LINES[sentWith as keyof typeof LINES]}”` : "Sent you a sticker";
}
