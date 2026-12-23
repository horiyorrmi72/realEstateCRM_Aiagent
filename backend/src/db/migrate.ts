/**
 * Applies Drizzle migrations, then hardens row-level security.
 *
 * Runs as the schema owner (MIGRATION_DATABASE_URL, falling back to
 * DATABASE_URL). After migrating it:
 *   1. FORCEs RLS on every RLS-enabled table, so policies also apply to the
 *      table owner (Postgres exempts owners otherwise).
 *   2. Grants DML on all tables to APP_DATABASE_ROLE (the restricted role the
 *      API connects as), if configured.
 * Both steps are idempotent and cover tables added by future migrations.
 *
 * Usage: pnpm db:migrate
 */
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

export const runMigrations = async (url: string, appRole?: string) => {
  if (appRole && !/^[a-z_][a-z0-9_]*$/.test(appRole)) throw new Error("APP_DATABASE_ROLE must be a plain identifier");

  const pool = new Pool({ connectionString: url, max: 1 });
  try {
    await migrate(drizzle({ client: pool }), { migrationsFolder: "drizzle" });

    await pool.query(`
      do $$
      declare t record;
      begin
        for t in
          select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
          where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity
        loop
          execute format('alter table public.%I force row level security', t.relname);
        end loop;
      end $$;
    `);

    if (appRole) {
      await pool.query(`grant usage on schema public to ${appRole}`);
      await pool.query(`grant select, insert, update, delete on all tables in schema public to ${appRole}`);
      await pool.query(`grant usage, select on all sequences in schema public to ${appRole}`);
    }
  } finally {
    await pool.end();
  }
};

if (require.main === module) {
  const url = process.env.MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!url) throw new Error("Set MIGRATION_DATABASE_URL (schema owner) or DATABASE_URL");
  runMigrations(url, process.env.APP_DATABASE_ROLE)
    .then(() => {
      // eslint-disable-next-line no-console
      console.log("Migrations applied; row-level security forced on all tenant tables.");
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error(err);
      process.exit(1);
    });
}
