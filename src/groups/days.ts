import { z } from "zod";
import { KEPT_DAYS } from "./limits.js";

/**
 * Calendar days, as `yyyy-mm-dd` text, which sorts in date order. The app sends
 * the person's own days and the server doesn't know their time zone, so it
 * allows for all of them.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** The time zones furthest ahead of UTC and behind it, in hours. */
export const FURTHEST_AHEAD = 14;
const FURTHEST_BEHIND = -12;

/** A real date: `2026-02-30` isn't one. */
export const Day = z.iso.date();

/** The UTC day of `now`. */
export const dayOf = (now: Date): string => now.toISOString().slice(0, 10);

const inZone = (now: Date, hours: number): string => dayOf(new Date(now.getTime() + hours * HOUR_MS));
const plusDays = (day: string, days: number): string => dayOf(new Date(Date.parse(day) + days * DAY_MS));

/** The latest day it is anywhere. Anything after it is in the future for everyone. */
export const latestToday = (now: Date): string => inZone(now, FURTHEST_AHEAD);

/** Whether it's `day` now, somewhere. */
export const isTodaySomewhere = (day: string, now: Date): boolean => day >= inZone(now, FURTHEST_BEHIND) && day <= latestToday(now);

/** The oldest day kept. The clean-up deletes what's before it. */
export const oldestKept = (now: Date): string => plusDays(dayOf(now), -KEPT_DAYS);

export type WeekFailure = "not_a_friday" | "future" | "too_old" | "outside_week";

/** What's wrong with a Friday to Thursday week starting on `start`, or `null`. All of it has to be within what's kept. */
export function checkWeek(start: string, now: Date): WeekFailure | null {
  if (new Date(start).getUTCDay() !== 5) return "not_a_friday";
  if (start > latestToday(now)) return "future";
  return start < oldestKept(now) ? "too_old" : null;
}

/** As `checkWeek`, and every one of `days` is in that week and not in the future. */
export function checkWeekDays(start: string, days: readonly string[], now: Date): WeekFailure | null {
  const failure = checkWeek(start, now);
  if (failure !== null) return failure;
  const end = plusDays(start, 6);
  if (days.some((day) => day < start || day > end)) return "outside_week";
  return days.some((day) => day > latestToday(now)) ? "future" : null;
}
