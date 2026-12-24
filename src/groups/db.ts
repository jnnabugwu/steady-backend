import { attachDatabasePool } from "@vercel/functions";
import pg from "pg";

/**
 * The groups database (Postgres). Only the groups endpoints use it: the coach
 * and food endpoints never do.
 */
export type GroupsDb = pg.Pool;

/** What a query needs: the pool, or one client inside a transaction. */
export type Queryable = Pick<pg.Pool, "query"> | Pick<pg.PoolClient, "query">;

/** Under the functions' 15 s `maxDuration`, so the app gets an answer. */
const TIMEOUT_MS = 5_000;

export function createGroupsDb(connectionString: string): GroupsDb {
  const pool = new pg.Pool({
    connectionString,
    // Each function instance has its own pool, so keep it small.
    max: 5,
    idleTimeoutMillis: 5_000,
    connectionTimeoutMillis: TIMEOUT_MS,
    // Timed by the client: connection poolers can refuse `statement_timeout`.
    query_timeout: TIMEOUT_MS,
  });
  // An idle connection the server dropped. The pool replaces it; without a
  // listener the error would end the process.
  pool.on("error", () => {});
  // Closes idle connections before Vercel suspends the instance.
  attachDatabasePool(pool);
  return pool;
}

/** Postgres cancelled the transaction so another could finish: safe to run again. */
const RETRYABLE = new Set(["40001", "40P01"]);
const MAX_ATTEMPTS = 3;

/** The SQLSTATE (`23505`) or Node error code (`ECONNREFUSED`) of a failure, if it has one. */
export function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : undefined;
}

/**
 * Runs `work` in one transaction. Everything it does is kept, or nothing is.
 * After a deadlock it runs again, so `work` must only touch the database.
 */
export async function inTransaction<T>(db: GroupsDb, work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const client = await db.connect();
    let broken = false;
    try {
      await client.query("begin");
      const result = await work(client);
      await client.query("commit");
      return result;
    } catch (error) {
      try {
        await client.query("rollback");
      } catch {
        broken = true;
      }
      if (attempt >= MAX_ATTEMPTS || !RETRYABLE.has(errorCode(error) ?? "")) throw error;
    } finally {
      // A connection that couldn't roll back is closed, not reused.
      client.release(broken);
    }
  }
}
