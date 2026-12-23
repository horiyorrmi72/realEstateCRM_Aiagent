import { and, asc, eq } from "drizzle-orm";
import { withTenant } from "../../db/tenant";
import { conflict, isUniqueViolation, notFound } from "../../lib/errors";
import { roles, type PermissionEntry } from "./identity.schema";

/** Modules that custom roles grant access to (consumed by the frontend). */
export const PERMISSION_MODULES = [
  "contacts",
  "leads",
  "tasks",
  "meetings",
  "emails",
  "calls",
  "textMessages",
  "documents",
  "catalog",
  "reporting",
  "leadQualifier",
  "customerService",
] as const;

const withAllModules = (permissions: PermissionEntry[] = []): PermissionEntry[] =>
  PERMISSION_MODULES.map(
    (module) =>
      permissions.find((p) => p.module === module) ?? { module, create: false, view: false, update: false, delete: false }
  );

export const listRoles = (orgId: string) =>
  withTenant(orgId, (tx) => tx.select().from(roles).where(eq(roles.organizationId, orgId)).orderBy(asc(roles.name)));

export interface RoleInput {
  name: string;
  description?: string;
  permissions?: PermissionEntry[];
}

export const createRole = (orgId: string, input: RoleInput) =>
  withTenant(orgId, async (tx) => {
    try {
      const [role] = await tx
        .insert(roles)
        .values({
          organizationId: orgId,
          name: input.name,
          description: input.description ?? "",
          permissions: withAllModules(input.permissions),
        })
        .returning();
      return role!;
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict(`Role "${input.name}" already exists`);
      throw err;
    }
  });

export const updateRole = (orgId: string, roleId: string, input: Partial<RoleInput>) =>
  withTenant(orgId, async (tx) => {
    try {
      const [role] = await tx
        .update(roles)
        .set({
          name: input.name,
          description: input.description,
          permissions: input.permissions ? withAllModules(input.permissions) : undefined,
        })
        .where(and(eq(roles.organizationId, orgId), eq(roles.id, roleId)))
        .returning();
      if (!role) throw notFound("Role");
      return role;
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict(`Role "${input.name}" already exists`);
      throw err;
    }
  });

export const deleteRole = (orgId: string, roleId: string) =>
  withTenant(orgId, async (tx) => {
    const deleted = await tx
      .delete(roles)
      .where(and(eq(roles.organizationId, orgId), eq(roles.id, roleId)))
      .returning({ id: roles.id });
    if (!deleted.length) throw notFound("Role");
  });
