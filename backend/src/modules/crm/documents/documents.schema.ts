import { sql } from "drizzle-orm";
import { bigint, index, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { deletedAt, primaryId, timestamps } from "../../../db/columns";
import { organizationId, tenantPolicies } from "../../../db/tenantColumns";
import { users } from "../../identity/identity.schema";
import { contacts } from "../contacts/contacts.schema";
import { leads } from "../leads/leads.schema";

export const documentFolders = pgTable(
  "document_folders",
  {
    id: primaryId(),
    organizationId: organizationId(),
    name: text().notNull(),
    createdById: uuid().references(() => users.id, { onDelete: "set null" }),
    ...timestamps(),
  },
  (t) => [uniqueIndex("document_folders_org_name_unique").on(t.organizationId, sql`lower(${t.name})`), ...tenantPolicies()]
);

export const documents = pgTable(
  "documents",
  {
    id: primaryId(),
    organizationId: organizationId(),
    folderId: uuid()
      .notNull()
      .references(() => documentFolders.id, { onDelete: "cascade" }),
    fileName: text().notNull(),
    /** Path relative to UPLOAD_DIR; never exposed. Files are served via an authenticated download route. */
    storageKey: text().notNull(),
    mimeType: text(),
    sizeBytes: bigint({ mode: "number" }),
    contactId: uuid().references(() => contacts.id, { onDelete: "set null" }),
    leadId: uuid().references(() => leads.id, { onDelete: "set null" }),
    createdById: uuid().references(() => users.id, { onDelete: "set null" }),
    deletedAt: deletedAt(),
    ...timestamps(),
  },
  (t) => [index().on(t.folderId), index().on(t.contactId), index().on(t.leadId), ...tenantPolicies()]
);

export type Document = typeof documents.$inferSelect;
