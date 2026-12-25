import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";
import type { AttestDeps, AuthDeps, CoachDeps, FoodDeps, GroupsDeps, SubscriptionDeps } from "../src/deps.js";
import type { GroupsDb } from "../src/groups/db.js";
import { leaveGroup } from "../src/groups/groups.js";
import { GroupId, MemberId } from "../src/groups/ids.js";

/**
 * The boundaries in CLAUDE.md, checked by breaking them. The types are
 * checked by `npm run typecheck`: an assignment that stops compiling means a
 * part was given something it shouldn't have.
 */
type Has<T, K extends string> = K extends keyof T ? true : false;

const noGroupsDb: [
  Has<AuthDeps, "groupsDb">,
  Has<SubscriptionDeps, "groupsDb">,
  Has<AttestDeps, "groupsDb">,
  Has<CoachDeps, "groupsDb">,
  Has<FoodDeps, "groupsDb">,
] = [false, false, false, false, false];
const groupsHasNoModel: [Has<GroupsDeps, "upstream">, Has<GroupsDeps, "food">, Has<GroupsDeps, "subscriptions">] = [false, false, false];

describe("import boundaries", () => {
  const eslint = new ESLint();
  /** Whether lint refuses `from` in a file that exists at `file`. */
  const refused = async (file: string, from: string): Promise<boolean> => {
    const [result] = await eslint.lintText(`import "${from}";\n`, { filePath: file });
    const fatal = result?.messages.find((message) => message.fatal);
    if (fatal !== undefined) throw new Error(fatal.message);
    return result?.messages.some((message) => message.ruleId === "no-restricted-imports") ?? false;
  };

  it.each([
    ["src/coach/prompt.ts", "../groups/db.js"],
    ["src/coach/prompt.ts", "../food/request.js"],
    ["src/coach/prompt.ts", "../handlers/reply.js"],
    ["src/food/request.ts", "../coach/request.js"],
    ["src/food/request.ts", "../groups/members.js"],
    ["src/food/request.ts", "pg"],
    ["src/groups/members.ts", "../coach/prompt.js"],
    ["src/groups/members.ts", "../subscription/subscription.js"],
    ["src/handlers/reply.ts", "../groups/db.js"],
    ["src/handlers/food.ts", "../groups/db.js"],
    ["src/handlers/groups.ts", "../coach/prompt.js"],
    ["src/handlers/groups.ts", "../request.js"],
    ["src/auth.ts", "./groups/db.js"],
    ["src/rate-limit.ts", "./handlers/reply.js"],
    ["src/subscription/subscription.ts", "../groups/db.js"],
  ])("%s can't import %s", async (file, from) => {
    expect(await refused(file, from)).toBe(true);
  }, 30_000);

  it.each([
    ["src/coach/request.ts", "../subscription/subscription.js"],
    ["src/groups/db.ts", "pg"],
    ["src/handlers/groups.ts", "../groups/members.js"],
    ["src/deps.ts", "./groups/db.js"],
  ])("%s can import %s", async (file, from) => {
    expect(await refused(file, from)).toBe(false);
  }, 30_000);
});

describe("ids", () => {
  it("can't be swapped (checked by typecheck)", () => {
    const memberId = MemberId.parse("5B0C2F0E-8f0e-4a53-9d43-1c1f6a3f1c11");
    const groupId = GroupId.parse(memberId);
    // Never called: these lines only have to not compile.
    const mistakes = (db: GroupsDb) => [
      // @ts-expect-error a group id where a member id goes, and the other way round
      leaveGroup(db, groupId, memberId),
      // @ts-expect-error text nobody has checked
      leaveGroup(db, "5b0c2f0e-8f0e-4a53-9d43-1c1f6a3f1c11", groupId),
    ];
    expect(mistakes).toBeTypeOf("function");
    expect(memberId).toBe("5b0c2f0e-8f0e-4a53-9d43-1c1f6a3f1c11");
    expect(MemberId.safeParse("not an id").success).toBe(false);
  });

  it("can't be cast into being", async () => {
    const [result] = await new ESLint().lintText('import type { MemberId } from "./ids.js";\nexport const id = "x" as MemberId;\n', {
      filePath: "src/groups/members.ts",
    });
    expect(result?.messages.map((message) => message.ruleId)).toContain("no-restricted-syntax");
  }, 30_000);
});

describe("dependencies", () => {
  it("gives groupsDb to Groups alone, and Groups no model (checked by typecheck)", () => {
    expect([...noGroupsDb, ...groupsHasNoModel]).not.toContain(true);
  });
});
