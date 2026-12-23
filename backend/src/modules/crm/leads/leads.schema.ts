import { sql } from "drizzle-orm";
import { index, integer, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { deletedAt, primaryId, timestamps } from "../../../db/columns";
import { organizationId, tenantPolicies } from "../../../db/tenantColumns";
import { users } from "../../identity/identity.schema";

export const leads = pgTable(
  "leads",
  {
    id: primaryId(),
    organizationId: organizationId(),
    name: text().notNull(),
    email: text(),
    phoneNumber: text(),
    address: text(),
    source: text(),
    sourceDetails: text(),
    campaign: text(),
    status: text().notNull().default("new"),
    stage: text(),
    score: integer(),
    nextAction: text(),
    followUpAt: timestamp({ withTimezone: true, mode: "date" }),
    convertedAt: timestamp({ withTimezone: true, mode: "date" }),
    notes: text(),
    customFields: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    ownerId: uuid().references(() => users.id, { onDelete: "set null" }),
    assignedToId: uuid().references(() => users.id, { onDelete: "set null" }),
    createdById: uuid().references(() => users.id, { onDelete: "set null" }),
    deletedAt: deletedAt(),
    ...timestamps(),
  },
  (t) => [
    index().on(t.organizationId, t.createdAt),
    index().on(t.organizationId, t.status),
    index("leads_org_email_idx").on(t.organizationId, sql`lower(${t.email})`),
    ...tenantPolicies(),
  ]
);

export type Lead = typeof leads.$inferSelect;
