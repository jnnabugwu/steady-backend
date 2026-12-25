import { migrate } from "../src/groups/migrate.js";
import { openGroupsDb } from "./groups-db.js";

/** `npm run db:migrate`: applies `migrations/` to `GROUPS_DATABASE_URL`. README.md, "Groups database". */
const db = await openGroupsDb();
try {
  const applied = await migrate(db);
  console.log(applied.length === 0 ? "Already up to date." : `Applied: ${applied.join(", ")}`);
} finally {
  await db.end();
}
