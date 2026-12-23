import { index, jsonb, numeric, pgTable, primaryKey, text, uuid } from "drizzle-orm/pg-core";
import { deletedAt, primaryId, timestamps } from "../../../db/columns";
import { organizationId, tenantPolicies } from "../../../db/tenantColumns";
import { users } from "../../identity/identity.schema";
import { contacts } from "../contacts/contacts.schema";

/**
 * What an organization sells: properties for a real-estate agency, plans for
 * a SaaS company, products for a shop. Industry-specific details live in
 * `attributes` (e.g. bedrooms, squareFootage for real estate).
 */
export interface CatalogMedia {
  kind: "photo" | "video" | "floor_plan" | "document" | "other";
  url: string;
  storageKey: string;
  fileName: string;
  uploadedAt: string;
}

export const catalogItems = pgTable(
  "catalog_items",
  {
    id: primaryId(),
    organizationId: organizationId(),
    name: text().notNull(),
    category: text(),
    description: text(),
    status: text().notNull().default("active"),
    price: numeric({ precision: 14, scale: 2 }),
    currency: text().notNull().default("USD"),
    sku: text(),
    attributes: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    media: jsonb().$type<CatalogMedia[]>().notNull().default([]),
    createdById: uuid().references(() => users.id, { onDelete: "set null" }),
    deletedAt: deletedAt(),
    ...timestamps(),
  },
  (t) => [index().on(t.organizationId, t.status), ...tenantPolicies()]
);

/** Catalog items a contact is interested in. */
export const contactInterests = pgTable(
  "contact_interests",
  {
    organizationId: organizationId(),
    contactId: uuid()
      .notNull()
      .references(() => contacts.id, { onDelete: "cascade" }),
    catalogItemId: uuid()
      .notNull()
      .references(() => catalogItems.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.contactId, t.catalogItemId] }),
    index().on(t.organizationId),
    index().on(t.catalogItemId),
    ...tenantPolicies(),
  ]
);

export type CatalogItem = typeof catalogItems.$inferSelect;
