import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { env } from "../config/env";
import { logger } from "../lib/logger";
import * as schema from "./schema";

export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: env.DATABASE_POOL_MAX,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000,
  // Kill runaway statements instead of letting them hold connections.
  statement_timeout: 30_000,
});

pool.on("error", (err) => logger.error("Postgres pool error", { err }));

export const db = drizzle({ client: pool, schema, casing: "snake_case" });

export type Database = typeof db;
export type Tx = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * Row-level security is only enforced for roles that are not superusers and do
 * not have BYPASSRLS. Check at boot so a misconfigured deployment is caught
 * immediately rather than silently running without the database safety net.
 */
export const assertRlsEnforced = async (): Promise<void> => {
  const { rows } = await pool.query<{ rolsuper: boolean; rolbypassrls: boolean; rolname: string }>(
    "select rolname, rolsuper, rolbypassrls from pg_roles where rolname = current_user"
  );
  const role = rows[0];
  if (role && (role.rolsuper || role.rolbypassrls)) {
    const msg =
      `Database role "${role.rolname}" bypasses row-level security. ` +
      "Connect the application as a non-superuser role without BYPASSRLS (see README: Database roles).";
    if (env.NODE_ENV === "production") throw new Error(msg);
    logger.warn(msg);
  }
};
