import { createGroupsDb, type GroupsDb } from "../src/groups/db.js";

/** Opens `GROUPS_DATABASE_URL` for a command, and says which database that is, without its credentials. */
export async function openGroupsDb(): Promise<GroupsDb> {
  const url = process.env.GROUPS_DATABASE_URL?.trim() ?? "";
  if (url === "") {
    console.error("GROUPS_DATABASE_URL is not set");
    process.exit(1);
  }
  const db = createGroupsDb(url);
  const { rows } = await db.query<{ name: string }>("select current_database() as name");
  console.log(`Database: ${rows[0]?.name} at ${new URL(url).hostname}`);
  return db;
}
