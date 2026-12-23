import { sql } from "drizzle-orm";
import { jsonb, pgEnum, pgPolicy, pgTable, text, uuid } from "drizzle-orm/pg-core";
import type { Industry } from "../../config/industries";
import type { FeatureKey, FeatureSettings } from "../../core/features";
import { primaryId, tenantPredicate, timestamps } from "../../db/columns";

export const organizationStatus = pgEnum("organization_status", ["active", "suspended"]);

/**
 * Encrypted (see lib/crypto) per-tenant secrets. Never returned by the API.
 * webhookKey: authenticates inbound webhooks for this organization.
 * calApiKey:  cal.com API key for appointment booking.
 */
export interface OrganizationSecrets {
  webhookKey?: string;
  calApiKey?: string;
}

export const organizations = pgTable(
  "organizations",
  {
    id: primaryId(),
    name: text().notNull(),
    slug: text().notNull().unique(),
    industry: text().$type<Industry>().notNull().default("generic"),
    status: organizationStatus().notNull().default("active"),
    plan: text().notNull().default("starter"),
    contactEmail: text(),
    timezone: text().notNull().default("UTC"),
    /** Non-secret identifier used by the embeddable chat widget. */
    publicKey: text().notNull().unique(),
    enabledFeatures: text()
      .array()
      .$type<FeatureKey[]>()
      .notNull()
      .default(sql`'{}'::text[]`),
    featureSettings: jsonb().$type<FeatureSettings>().notNull(),
    secrets: jsonb().$type<OrganizationSecrets>().notNull().default({}),
    stripeCustomerId: text(),
    createdById: uuid(),
    ...timestamps(),
  },
  () => [
    // An organization can only see its own row unless platform code bypasses scoping.
    pgPolicy("tenant_isolation", { for: "all", using: tenantPredicate("id"), withCheck: tenantPredicate("id") }),
  ]
);

export type Organization = typeof organizations.$inferSelect;
export type NewOrganization = typeof organizations.$inferInsert;
