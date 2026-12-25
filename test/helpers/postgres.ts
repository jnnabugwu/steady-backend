import { randomBytes } from "node:crypto";
import pg from "pg";
import { createGroupsDb, type GroupsDb } from "../../src/groups/db.js";
import { migrate } from "../../src/groups/migrate.js";

/**
 * A real Postgres for the groups tests, from `GROUPS_TEST_DATABASE_URL`
 * (README.md, "Tests and CI"). Its role needs CREATEDB: every test file gets
 * a new database and drops it afterwards, so the one named in the URL is
 * never touched.
 */
const url = process.env.GROUPS_TEST_DATABASE_URL;

/** Skip the groups tests without a database, except in CI, where that would hide them. */
export const skipWithoutPostgres = url === undefined && process.env.CI === undefined;
if (skipWithoutPostgres) process.stderr.write("GROUPS_TEST_DATABASE_URL is not set: skipping the Postgres tests\n");

export interface TestDatabase {
  db: GroupsDb;
  /** For a command that opens it itself. */
  url: string;
  drop(): Promise<void>;
}

/** A new, empty database; `migrated: false` leaves the migrations to the test. */
export async function createTestDatabase({ migrated = true } = {}): Promise<TestDatabase> {
  if (url === undefined) throw new Error("GROUPS_TEST_DATABASE_URL is not set");
  const name = `steady_test_${randomBytes(6).toString("hex")}`;
  const asAdmin = async (sql: string) => {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      await client.query(sql);
    } finally {
      await client.end();
    }
  };
  await asAdmin(`create database ${name}`);
  const own = new URL(url);
  own.pathname = `/${name}`;
  const db = createGroupsDb(own.href);
  if (migrated) await migrate(db);
  return {
    db,
    url: own.href,
    async drop() {
      await db.end();
      await asAdmin(`drop database ${name} with (force)`);
    },
  };
}
