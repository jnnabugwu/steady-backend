import { failureReason } from "../failure.js";
import type { Push, PushEnvironment, Pusher, PushResult } from "./apns.js";
import { inTransaction, type GroupsDb, type Queryable } from "./db.js";
import { countGroups, lockMember, type DoneResult } from "./groups.js";
import type { GroupId, MemberId } from "./ids.js";
import { waveBody, type WaveExtra } from "./wave-extras.js";

/** "Maya waved at you": who gets it, when, and what it says (steady-backend#28). */

/** An iPhone and an iPad, with room for one replaced. The oldest go first. */
const DEVICES_KEPT = 5;
/** A wave is about today, so an old one isn't worth delivering. */
const EXPIRES_MS = 12 * 60 * 60 * 1000;
/** Quiet from 9 PM to 9 AM, where they are. */
const QUIET_FROM = 21;
const QUIET_UNTIL = 9;

export interface PushDevice {
  token: string;
  environment: PushEnvironment;
  timeZone: string;
}

export function isTimeZone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** The date and hour in a time zone. */
export function localTime(now: Date, timeZone: string): { day: string; hour: number } {
  const parts = new Intl.DateTimeFormat("en", {
    timeZone, calendar: "gregory", numberingSystem: "latn", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit",
  }).formatToParts(now);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return { day: `${part("year")}-${part("month")}-${part("day")}`, hour: Number(part("hour")) };
}

/** Sends this device wave notifications from now on. The same token again updates it, whoever had it. */
export function registerDevice(db: GroupsDb, memberId: MemberId, { token, environment, timeZone }: PushDevice, now: Date): Promise<DoneResult> {
  return inTransaction<DoneResult>(db, async (client) => {
    // Locked, so leaving their last group can't leave a token behind.
    if (!(await lockMember(client, memberId))) return { ok: false, code: "member_gone" };
    if ((await countGroups(client, memberId)) === 0) return { ok: false, code: "group_not_found" };
    await client.query(
      `insert into push_devices (token, member_id, environment, time_zone, registered_at) values ($1, $2, $3, $4, $5)
       on conflict (token) do update set member_id = excluded.member_id, environment = excluded.environment,
         time_zone = excluded.time_zone, registered_at = excluded.registered_at`,
      [token, memberId, environment, timeZone, now],
    );
    await client.query(
      `delete from push_devices where token in (
         select token from push_devices where member_id = $1 order by registered_at desc, token offset ${DEVICES_KEPT})`,
      [memberId],
    );
    return { ok: true };
  });
}

export async function forgetDevice(db: Queryable, memberId: MemberId, token: string): Promise<void> {
  await db.query("delete from push_devices where token = $1 and member_id = $2", [token, memberId]);
}

interface Target {
  token: string;
  environment: PushEnvironment;
  time_zone: string;
  registered_at: Date;
  from_name: string;
  group_id: GroupId;
}

/** Their devices, the last registered first, if the two still share a group: the one `to` joined first is the one to open. */
async function targets(db: Queryable, from: MemberId, to: MemberId): Promise<Target[]> {
  const { rows } = await db.query<Target>(
    `select d.token, d.environment, d.time_zone, d.registered_at, m.name as from_name, shared.group_id
     from push_devices d
     join members m on m.id = $1
     cross join lateral (
       select mine.group_id from memberships mine
       join memberships theirs on theirs.group_id = mine.group_id and theirs.member_id = $1
       where mine.member_id = d.member_id order by mine.joined_at, mine.group_id limit 1) shared
     where d.member_id = $2 order by d.registered_at desc, d.token`,
    [from, to],
  );
  return rows;
}

function toPush({ token, environment, time_zone, from_name, group_id }: Target, sentWith: WaveExtra | null, now: Date): Push {
  const { hour } = localTime(now, time_zone);
  const quiet = hour >= QUIET_FROM || hour < QUIET_UNTIL;
  return {
    token,
    environment,
    quiet,
    expiresAt: new Date(now.getTime() + EXPIRES_MS),
    payload: {
      aps: {
        alert: { title: `${from_name} waved at you`, body: waveBody(sentWith) },
        category: "steady.wave",
        ...(quiet ? { "interruption-level": "passive" } : { sound: "default" }),
      },
      groupId: group_id,
    },
  };
}

/**
 * Tells `to` that `from` waved, unless a wave notification already went to them
 * today, whoever and whichever group it was from. Never throws: the wave is
 * stored. The answer is what to log when it should have gone and didn't.
 */
export async function pushWave(
  db: GroupsDb,
  pusher: () => Pusher | null,
  { from, to, sentWith }: { from: MemberId; to: MemberId; sentWith: WaveExtra | null },
  now: Date,
): Promise<string | null> {
  try {
    const devices = await targets(db, from, to);
    if (devices[0] === undefined) return null;
    const apple = pusher();
    if (apple === null) return "not_configured";

    // Taken before sending, so of two waves at once only one notifies.
    const { day } = localTime(now, devices[0].time_zone);
    const taken = await db.query(
      "update members set wave_pushed_on = $2 where id = $1 and (wave_pushed_on is null or wave_pushed_on < $2)",
      [to, day],
    );
    if (taken.rowCount !== 1) return null;

    const results = await Promise.all(devices.map((device) => apple.send(toPush(device, sentWith, now), now)));
    for (const [i, result] of results.entries()) {
      // Not if the app has sent it again meanwhile.
      if (result.kind === "gone") await db.query("delete from push_devices where token = $1 and registered_at = $2", [devices[i]!.token, devices[i]!.registered_at]);
    }
    if (results.some((result) => result.kind === "sent")) return null;
    const unknown = results.find((result) => result.kind === "unknown");
    // Nothing arrived, for certain: the next wave today can still notify.
    if (unknown === undefined) await db.query("update members set wave_pushed_on = null where id = $1 and wave_pushed_on = $2", [to, day]);
    return unknown?.reason ?? results.find((result): result is PushResult & { kind: "refused" } => result.kind === "refused")?.reason ?? null;
  } catch (error) {
    return failureReason(error);
  }
}
