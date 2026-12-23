import { sql } from "drizzle-orm";
import { z } from "zod";
import { db, type Tx } from "./client";

/**
 * Every database operation runs in one of two contexts:
 *
 * withTenant(orgId, fn)
 *   A transaction with `app.organization_id` set (transaction-local). The RLS
 *   policies on every tenant table hide and reject rows of other
 *   organizations. Services still filter by organizationId explicitly;
 *   RLS backs that up.
 *
 * withSystem(fn)
 *   A transaction with scoping bypassed. Only for platform concerns that are
 *   legitimately cross-tenant: login lookups, resolving which tenant a webhook
 *   belongs to, the call scheduler's queue scan, super-admin tools.
 *
 * Keep these transactions short: do slow I/O (LLM calls, HTTP) between them,
 * never inside them.
 */
const uuidSchema = z.uuid();

export const withTenant = async <T>(organizationId: string, fn: (tx: Tx) => Promise<T>): Promise<T> => {
  // Validated so a malformed id can never reach set_config.
  const orgId = uuidSchema.parse(organizationId);
  return db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.organization_id', ${orgId}, true)`);
    return fn(tx);
  });
};

export const withSystem = async <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
  db.transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.bypass_rls', 'on', true)`);
    return fn(tx);
  });

export type { Tx };
