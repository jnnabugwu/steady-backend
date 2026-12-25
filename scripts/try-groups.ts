import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { HEADERS } from "../src/auth.js";
import type { Deps } from "../src/deps.js";
import { MEMBER_HEADERS } from "../src/groups/auth.js";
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
    const handler = routes[`${incoming.method} ${incoming.url}`];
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
async function step<T>(what: string, expected: number, method: string, path: string, who: Member | null, body?: unknown): Promise<T> {
  const auth: Record<string, string> = who === null ? { [HEADERS.devBypass]: token } : { [MEMBER_HEADERS.id]: who.memberId, [MEMBER_HEADERS.secret]: who.secret };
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
  const maya = await step<Member>("Maya joins Steady's groups", 201, "POST", "/members", null, { name: "Maya" });
  const sam = await step<Member>("Sam too", 201, "POST", "/members", null, { name: "Sam" });
  const ana = await step<Member>("and Ana", 201, "POST", "/members", null, { name: "Ana" });
  const { group } = await step<{ group: Group }>("Maya starts a group", 201, "POST", "", maya, { name: "Crew" });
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
  const handedOn = hers.length === 1 && hers[0]?.members.length === 1 && hers[0].members[0]?.runsGroup === true;
  if (!handedOn) failures++;
  console.log(`${handedOn ? "ok  " : "FAIL"} Ana runs it now`);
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
