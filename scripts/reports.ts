import { createInterface } from "node:readline";
import type { GroupsDb } from "../src/groups/db.js";
import { banPerson, dismissReport, findBan, findReport, liftBan, listWaitingReports, RESET_NAMES, resetName, type ReportView } from "../src/groups/moderation.js";
import { openGroupsDb } from "./groups-db.js";

/** `npm run reports`: what Jordan does about a report. README.md, "Handling reports". */
const USAGE = `npm run reports -- <command>

  list                 the reports waiting, oldest first
  show <report>        one report
  dismiss <report>     nothing wrong: close it
  reset-name <report>  change the name to "${RESET_NAMES.member}" or "${RESET_NAMES.group}"; the app asks for another
  ban <report>         ban the person, and delete everything they sent
  lift-ban <code>      undo a ban, from the code they quote

<report> is its id, or how it starts (4 characters or more).`;

const REASONS = { offensive_name: "offensive name", impersonation: "pretending to be someone", bothering_me: "bothering me", other: "something else" };
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** Quoted, so a name can't pass for part of the message. */
const quote = (name: string) => JSON.stringify(name);
const CHANGED = "Something changed since you were shown this, so nothing was done. Try again.";

function describe(report: ReportView): string {
  const { person } = report;
  return [
    `Report ${report.id}`,
    `  Sent:      ${report.createdAt.toISOString().slice(0, 16).replace("T", " ")} UTC`,
    `  Reason:    ${REASONS[report.reason]}`,
    `  About:     a ${report.about}'s name, ${quote(report.nameThen)}`,
    `  Name now:  ${report.nameNow === report.nameThen ? "the same" : quote(report.nameNow)}`,
    `  ${report.about === "group" ? "Runs it:  " : "Person:   "} ${quote(person.name)}, in ${plural(person.groups, "group")}, runs ${person.runs}`,
    `  Status:    ${report.handledOn === null ? "waiting" : `handled on ${report.handledOn}`}`,
  ].join("\n");
}

/** Anything but `word`, or no answer at all, is a no. */
function confirm(question: string, word: string): Promise<boolean> {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    input.once("close", () => resolve(false));
    input.question(`${question}\nType ${word} to go ahead: `, (answer) => {
      resolve(answer.trim().toLowerCase() === word);
      input.close();
    });
  });
}

/** What happened, and whether it worked. */
type Outcome = [ok: boolean, message: string];
const CANCELLED: Outcome = [false, "\nNothing was changed."];

async function act(db: GroupsDb, command: string, report: ReportView): Promise<Outcome> {
  const { person, about, nameNow } = report;
  switch (command) {
    case "dismiss":
      return (await dismissReport(db, report.id, new Date())) ? [true, "Dismissed."] : [false, "It was already handled."];
    case "reset-name": {
      if (nameNow !== report.nameThen) console.log("\nThey have already changed the name that was reported.");
      if (!(await confirm(`\nThis changes ${quote(nameNow)} to ${quote(RESET_NAMES[about])}.`, "reset"))) return CANCELLED;
      return (await resetName(db, report, new Date())) ? [true, "Changed. The app will ask for another name."] : [false, CHANGED];
    }
    case "ban": {
      if (about === "group") console.log(`\n${quote(person.name)} runs this group now, and may not be who named it.`);
      const what = `\nThis bans ${quote(person.name)} for a year and deletes everything they sent. It can't be undone: lifting the ban doesn't bring anything back.`;
      if (!(await confirm(what, "ban"))) return CANCELLED;
      if (!(await banPerson(db, report, new Date()))) return [false, CHANGED];
      const left = await findReport(db, report.id);
      return [true, left?.handledOn === null ? "Banned. The group still has the reported name: use reset-name to change it." : "Banned."];
    }
    default:
      return [true, ""];
  }
}

async function run(db: GroupsDb, command: string, argument: string): Promise<Outcome> {
  if (command === "list") {
    const reports = await listWaitingReports(db);
    return [true, reports.length === 0 ? "No reports waiting." : reports.map(describe).join("\n\n")];
  }
  if (command === "lift-ban") {
    const ban = await findBan(db, argument);
    if (ban === null) return [false, "No ban with that code."];
    if (!(await confirm(`Banned on ${ban.bannedOn}, for: ${REASONS[ban.reason]}. This lets them use groups again.`, "lift"))) return CANCELLED;
    return (await liftBan(db, ban)) ? [true, "Lifted. They start again as a new member."] : [false, "It was already lifted."];
  }
  const report = await findReport(db, argument);
  if (report === null) return [false, "No single report with that id."];
  console.log(describe(report));
  return act(db, command, report);
}

const [command = "", argument, ...rest] = process.argv.slice(2);
const wantsArgument = ["show", "dismiss", "reset-name", "ban", "lift-ban"].includes(command);
if (rest.length > 0 || !(command === "list" ? argument === undefined : wantsArgument && argument !== undefined)) {
  console.error(USAGE);
  process.exit(1);
}
const db = await openGroupsDb();
try {
  const [ok, message] = await run(db, command, argument ?? "");
  if (message !== "") console.log(message);
  process.exitCode = ok ? 0 : 1;
} finally {
  await db.end();
}
