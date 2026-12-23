import { pgPolicy, uuid } from "drizzle-orm/pg-core";
import { organizations } from "../modules/organizations/organizations.schema";
import { tenantPredicate } from "./columns";

/**
 * Every tenant-owned table uses these two helpers:
 *   organizationId: owning organization (cascade-deleted with it)
 *   tenantPolicies: the RLS policy that confines rows to that organization
 *
 * The application also filters by organization_id explicitly in every query;
 * RLS is the second, database-enforced line of defense.
 */
export const organizationId = () =>
  uuid()
    .notNull()
    .references(() => organizations.id, { onDelete: "cascade" });

export const tenantPolicies = () => [
  pgPolicy("tenant_isolation", { for: "all", using: tenantPredicate(), withCheck: tenantPredicate() }),
];
