import { sql } from "drizzle-orm";
import { date, index, integer, jsonb, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { deletedAt, primaryId, timestamps } from "../../../db/columns";
import { organizationId, tenantPolicies } from "../../../db/tenantColumns";
import { users } from "../../identity/identity.schema";

export const contacts = pgTable(
  "contacts",
  {
    id: primaryId(),
    organizationId: organizationId(),
    firstName: text().notNull().default(""),
    lastName: text().notNull().default(""),
    title: text(),
    email: text(),
    phoneNumber: text(),
    mobileNumber: text(),
    address: text(),
    preferredContactMethod: text(),
    source: text(),
    status: text(),
    rating: integer(),
    occupation: text(),
    birthday: date(),
    tags: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    notes: text(),
    /** Industry-specific fields defined by each organization. */
    customFields: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    assignedToId: uuid().references(() => users.id, { onDelete: "set null" }),
    createdById: uuid().references(() => users.id, { onDelete: "set null" }),
    deletedAt: deletedAt(),
    ...timestamps(),
  },
  (t) => [
    index().on(t.organizationId, t.createdAt),
    index("contacts_org_email_idx").on(t.organizationId, sql`lower(${t.email})`),
    ...tenantPolicies(),
  ]
);

export type Contact = typeof contacts.$inferSelect;
