import { readdir, readFile } from "node:fs/promises";
import { inTransaction, type GroupsDb } from "./db.js";

const MIGRATIONS = new URL("../../migrations/", import.meta.url);

/**
 * Applies the migrations this database hasn't had, in name order, and returns
 * their names. One transaction: all of them apply, or none. The lock makes a
 * second run at the same time wait, then find nothing to do.
 *
 * Never edit a migration that has been applied; add another.
 */
export async function migrate(db: GroupsDb): Promise<string[]> {
  const names = (await readdir(MIGRATIONS)).filter((name) => name.endsWith(".sql")).sort();
  return inTransaction(db, async (client) => {
    await client.query("select pg_advisory_xact_lock(hashtext('steady-backend migrations'))");
    await client.query(
      "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())",
    );
    const { rows } = await client.query<{ name: string }>("select name from schema_migrations");
    const done = new Set(rows.map((row) => row.name));
    const pending = names.filter((name) => !done.has(name));
    for (const name of pending) {
      await client.query(await readFile(new URL(name, MIGRATIONS), "utf8"));
      await client.query("insert into schema_migrations (name) values ($1)", [name]);
    }
    return pending;
  });
}
