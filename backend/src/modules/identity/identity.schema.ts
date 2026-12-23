import { sql } from "drizzle-orm";
import { boolean, index, jsonb, pgEnum, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { deletedAt, primaryId, timestamps } from "../../db/columns";
import { organizationId, tenantPolicies } from "../../db/tenantColumns";
import { organizations } from "../organizations/organizations.schema";

/**
 * super_admin: platform operator, belongs to no organization
 * admin:       manages an organization (settings, team, features)
 * user:        organization staff (CRM users, human support agents)
 */
export const userRole = pgEnum("user_role", ["super_admin", "admin", "user"]);
export type UserRole = (typeof userRole.enumValues)[number];

export const users = pgTable(
  "users",
  {
    id: primaryId(),
    // Null only for super_admin accounts.
    organizationId: uuid().references(() => organizations.id, { onDelete: "cascade" }),
    email: text().notNull(),
    passwordHash: text().notNull(),
    firstName: text().notNull().default(""),
    lastName: text().notNull().default(""),
    phoneNumber: text(),
    role: userRole().notNull().default("user"),
    /** Customer-service departments this person handles escalations for. */
    departments: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    /** Whether this person currently accepts new escalated conversations. */
    isAvailable: boolean().notNull().default(true),
    isActive: boolean().notNull().default(true),
    lastLoginAt: timestamp({ withTimezone: true, mode: "date" }),
    deletedAt: deletedAt(),
    ...timestamps(),
  },
  (t) => [
    // Login is by email, so emails are unique platform-wide.
    uniqueIndex("users_email_unique").on(sql`lower(${t.email})`),
    index().on(t.organizationId),
    ...tenantPolicies(),
  ]
);

export interface PermissionEntry {
  module: string;
  create: boolean;
  view: boolean;
  update: boolean;
  delete: boolean;
}

/** Custom per-organization permission sets assignable to users. */
export const roles = pgTable(
  "roles",
  {
    id: primaryId(),
    organizationId: organizationId(),
    name: text().notNull(),
    description: text().notNull().default(""),
    permissions: jsonb().$type<PermissionEntry[]>().notNull().default([]),
    ...timestamps(),
  },
  (t) => [uniqueIndex("roles_org_name_unique").on(t.organizationId, sql`lower(${t.name})`), ...tenantPolicies()]
);

export const userRoles = pgTable(
  "user_roles",
  {
    organizationId: organizationId(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    roleId: uuid()
      .notNull()
      .references(() => roles.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.userId, t.roleId] }), index().on(t.organizationId), ...tenantPolicies()]
);

export type User = typeof users.$inferSelect;
export type Role = typeof roles.$inferSelect;
