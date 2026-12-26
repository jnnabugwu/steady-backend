import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { HEADERS } from "../src/auth.js";
import type { Deps } from "../src/deps.js";
import { MEMBER_HEADERS } from "../src/groups/auth.js";
import { latestToday } from "../src/groups/days.js";
import * as groups from "../src/handlers/groups.js";
import { makeDeps } from "../test/helpers/harness.js";
import { createTestDatabase } from "../test/helpers/postgres.js";

/**
 * `npm run try:groups`: three made-up people go through groups over HTTP, and
 * every answer is checked. It runs the real handlers in a server on this
 * machine, with a new database in your local Postgres (dropped at the end)
 * and counts kept in memory, so it touches nothing in Vercel, Neon or
 * Upstash. App Attest is the one part it skips. README.md, "Trying groups".
 */
if (!["localhost", "127.0.0.1", ""].includes(new URL(process.env.GROUPS_TEST_DATABASE_URL ?? "postgres://unset").hostname)) {
  console.error("GROUPS_TEST_DATABASE_URL must be a Postgres on this machine");
  process.exit(1);
}

const token = "dev-token-for-tests";
const routes: Record<string, (request: Request, deps: Deps) => Promise<Response>> = {
  "POST /api/groups/members": groups.handleCreateMember,
  "DELETE /api/groups/members/me": groups.handleDeleteMember,
  "GET /api/groups": groups.handleListGroups,
  "POST /api/groups": groups.handleCreateGroup,
  "PATCH /api/groups": groups.handleChangeGroup,
  "POST /api/groups/invite": groups.handleInvite,
  "POST /api/groups/join": groups.handleJoinGroup,
  "POST /api/groups/leave": groups.handleLeaveGroup,
  "POST /api/groups/remove": groups.handleRemoveFromGroup,
};
for (const [path, methods] of Object.entries(groups.SHARED_ENDPOINTS)) {
  for (const [method, endpoint] of Object.entries(methods)) if (endpoint !== undefined) routes[`${method} ${path}`] = endpoint.handle;
}

const database = await createTestDatabase();
const deps: Deps = { ...makeDeps({ groupsDb: database.db }), now: () => new Date(), randomBytes: (size) => new Uint8Array(randomBytes(size)) };
const server = createServer((incoming, outgoing) => {
  void (async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    const request = new Request(`http://localhost${incoming.url}`, {
      method: incoming.method ?? "GET",
      headers: incoming.headers as Record<string, string>,
      ...(chunks.length === 0 ? {} : { body: Buffer.concat(chunks) }),
    });
    const handler = routes[`${incoming.method} ${new URL(request.url).pathname}`];
    const response = handler === undefined ? new Response(null, { status: 404 }) : await handler(request, deps);
    outgoing.writeHead(response.status, Object.fromEntries(response.headers)).end(Buffer.from(await response.arrayBuffer()));
  })();
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

interface Member {
  memberId: string;
  secret: string;
}
interface Group {
  groupId: string;
  members: { name: string; runsGroup: boolean }[];
}

let failures = 0;
const check = (what: string, ok: boolean) => {
  if (!ok) failures++;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
};
async function step<T>(what: string, expected: number, method: string, path: string, who: Member | "cron" | null, body?: unknown): Promise<T> {
  const auth: Record<string, string> = who === "cron" ? { authorization: `Bearer ${deps.config.cronSecret}` } : who === null ? { [HEADERS.devBypass]: token } : { [MEMBER_HEADERS.id]: who.memberId, [MEMBER_HEADERS.secret]: who.secret };
  const response = await fetch(`${base}/api/groups${path}`, {
    method,
    headers: { "content-type": "application/json", ...auth },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  const ok = response.status === expected;
  if (!ok) failures++;
  console.log(`${ok ? "ok  " : "FAIL"} ${what}: ${response.status}${ok ? "" : ` (expected ${expected}) ${text}`}`);
  return (text === "" ? {} : JSON.parse(text)) as T;
}

try {
  const today = latestToday(new Date());
  const maya = await step<Member>("Maya joins Steady's groups", 201, "POST", "/members", null, { name: "Maya" });
  const sam = await step<Member>("Sam too", 201, "POST", "/members", null, { name: "Sam" });
  const ana = await step<Member>("and Ana", 201, "POST", "/members", null, { name: "Ana" });
  const { group } = await step<{ group: Group }>("Maya starts a group", 201, "POST", "", maya, { name: "Crew", today });
  const { groupId } = group;
  const { code } = await step<{ code: string }>("Maya makes an invite", 201, "POST", "/invite", maya, { groupId, on: true });
  await step("Sam joins with it", 200, "POST", "/join", sam, { code: `${code.slice(0, 4)}-${code.slice(4)}`.toLowerCase() });
  await step("Ana mistypes it: refused", 404, "POST", "/join", ana, { code: "33333333" });
  await step("Ana joins", 200, "POST", "/join", ana, { code });
  await step("Sam tries to rename the group: refused", 403, "PATCH", "", sam, { groupId, name: "Mine" });
  await step("Maya renames it and picks Ana to take over", 200, "PATCH", "", maya, { groupId, name: "Stackers", nextMemberId: ana.memberId });
  await step("Maya removes Sam", 204, "POST", "/remove", maya, { groupId, memberId: sam.memberId });
  await step("Sam tries the old code: refused", 404, "POST", "/join", sam, { code });
  await step("Maya leaves", 204, "POST", "/leave", maya, { groupId });
  const { groups: hers } = await step<{ groups: Group[] }>("Ana looks at her groups", 200, "GET", "", ana);
  check("Ana runs it now", hers.length === 1 && hers[0]?.members.length === 1 && hers[0].members[0]?.runsGroup === true);

  const again = await step<{ code: string }>("Ana makes an invite", 201, "POST", "/invite", ana, { groupId, on: true });
  await step("Sam joins again", 200, "POST", "/join", sam, { code: again.code, today });
  // The day it's furthest ahead of UTC: the first one Sam's friends can see.
  const start = new Date(Date.parse(today) - ((new Date(today).getUTCDay() + 2) % 7) * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  interface Week {
    members: { name: string; days: Record<string, string> }[];
  }
  const samsDays = async () =>
    (await step<Week>("Ana reads the group's week", 200, "POST", "/week", ana, { groupId, start })).members.find((m) => m.name === "Sam")?.days;
  await step("Sam sends his week", 204, "PUT", "/stones", sam, { start, days: { [today]: "logged" } });
  check("Ana sees Sam's stone", (await samsDays())?.[today] === "logged");
  await step("Sam sends the whole week, as he's agreed to", 204, "PUT", "/stones", sam, { start, days: { [start]: "partial", [today]: "logged" }, wholeWeek: true });
  check("Ana sees it from Friday, though he joined today", Object.keys((await samsDays()) ?? {})[0] === start);
  await step("Sam sends it with a skipped day: refused", 400, "PUT", "/stones", sam, { start, days: { [today]: "skipped" } });
  await step("Sam clears it", 204, "PUT", "/stones", sam, { start, days: {} });
  check("the stone is gone", Object.keys((await samsDays()) ?? { none: "" }).length === 0);
  await step("Ana waves at Sam with a line", 204, "POST", "/waves", ana, { memberId: sam.memberId, day: today, with: "line.thank-you" });
  await step("and again the same day", 204, "POST", "/waves", ana, { memberId: sam.memberId, day: today });
  await step("and with her own words: refused", 400, "POST", "/waves", ana, { memberId: sam.memberId, day: today, with: "Hello" });
  await step("Ana waves at Maya, who left: refused", 404, "POST", "/waves", ana, { memberId: maya.memberId, day: today });
  const { waves } = await step<{ waves: { name: string; with?: string }[] }>("Sam looks at today's waves", 200, "GET", `/waves?day=${today}`, sam);
  check("one, from Ana, with her line", waves.length === 1 && waves[0]?.name === "Ana" && waves[0].with === "line.thank-you");
  await step("Sam reports the group's name", 204, "POST", "/report", sam, { groupId, reason: "offensive_name" });
  await step("Sam tries to run the clean-up: refused", 401, "GET", "/clean-up", sam);
  await database.db.query("update members set last_seen_on = last_seen_on - 80 where id = $1", [sam.memberId]);
  await step("80 days without Sam later, the daily clean-up runs", 204, "GET", "/clean-up", "cron");
  const back = await step<{ groups: Group[]; leftGroups?: { inactiveMonths: number }[] }>("Sam opens Steady", 200, "GET", "", sam);
  check("he's out of the group, and told why", back.groups.length === 0 && back.leftGroups?.[0]?.inactiveMonths === 2);
  await step("Sam has seen it", 204, "POST", "/left-seen", sam, { groupId });

  for (const [name, who] of Object.entries({ Maya: maya, Sam: sam, Ana: ana })) await step(`${name} deletes their data`, 204, "DELETE", "/members/me", who);
} catch (error) {
  failures++;
  console.error(error);
} finally {
  server.close();
  await database.drop();
}
console.log(failures === 0 ? "\nAll good." : `\n${failures} failed.`);
process.exitCode = failures === 0 ? 0 : 1;
