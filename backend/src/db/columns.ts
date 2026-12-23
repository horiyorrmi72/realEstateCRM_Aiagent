import { sql } from "drizzle-orm";
import { timestamp, uuid } from "drizzle-orm/pg-core";

/** Column helpers shared by every table. Column names are snake_cased by the client config. */

export const primaryId = () => uuid().primaryKey().defaultRandom();

export const createdAt = () => timestamp({ withTimezone: true, mode: "date" }).notNull().defaultNow();

export const updatedAt = () =>
  timestamp({ withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

export const timestamps = () => ({ createdAt: createdAt(), updatedAt: updatedAt() });

/** Soft delete marker; rows with a value are hidden from normal reads. */
export const deletedAt = () => timestamp({ withTimezone: true, mode: "date" });

/**
 * Row-level-security predicate. A row is visible/writable only when its
 * organization_id equals the tenant set for the current transaction
 * (see db/tenant.ts), or when platform code explicitly bypasses scoping.
 */
export const tenantPredicate = (column = "organization_id") =>
  sql.raw(
    `(current_setting('app.bypass_rls', true) = 'on' OR ${column} = nullif(current_setting('app.organization_id', true), '')::uuid)`
  );
