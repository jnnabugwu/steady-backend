import { createGroupsDb } from "../src/groups/db.js";
import { migrate } from "../src/groups/migrate.js";

/** `npm run db:migrate`: applies `migrations/` to `GROUPS_DATABASE_URL`. README.md, "Groups database". */
const url = process.env.GROUPS_DATABASE_URL;
if (url === undefined || url.trim() === "") {
  console.error("GROUPS_DATABASE_URL is not set");
  process.exit(1);
}

const db = createGroupsDb(url.trim());
try {
  // Which database, without its credentials.
  const { rows } = await db.query<{ name: string }>("select current_database() as name");
  console.log(`Database: ${rows[0]?.name} at ${new URL(url.trim()).hostname}`);
  const applied = await migrate(db);
  console.log(applied.length === 0 ? "Already up to date." : `Applied: ${applied.join(", ")}`);
} finally {
  await db.end();
}
