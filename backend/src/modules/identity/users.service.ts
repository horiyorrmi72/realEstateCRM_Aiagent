import bcrypt from "bcryptjs";
import { and, arrayContains, asc, count, eq, ilike, inArray, isNull, ne, or, type SQL } from "drizzle-orm";
import { withTenant, type Tx } from "../../db/tenant";
import { badRequest, conflict, forbidden, isUniqueViolation, notFound } from "../../lib/errors";
import { likePattern, page, type Pagination } from "../../core/http";
import { roles, userRoles, users, type User, type UserRole } from "./identity.schema";

const BCRYPT_COST = 12;
export const hashPassword = (password: string) => bcrypt.hash(password, BCRYPT_COST);
export const verifyPassword = (password: string, hash: string) => bcrypt.compare(password, hash);

/** User fields safe to return from the API. */
export const publicUserColumns = {
  id: users.id,
  organizationId: users.organizationId,
  email: users.email,
  firstName: users.firstName,
  lastName: users.lastName,
  phoneNumber: users.phoneNumber,
  role: users.role,
  departments: users.departments,
  isAvailable: users.isAvailable,
  isActive: users.isActive,
  lastLoginAt: users.lastLoginAt,
  createdAt: users.createdAt,
  updatedAt: users.updatedAt,
};
export type PublicUser = Omit<User, "passwordHash" | "deletedAt">;

const inOrg = (orgId: string, ...conds: (SQL | undefined)[]) =>
  and(eq(users.organizationId, orgId), isNull(users.deletedAt), ...conds);

export interface ListUsersFilter extends Pagination {
  search?: string;
  role?: UserRole;
  department?: string;
  includeInactive?: boolean;
}

export const listUsers = (orgId: string, f: ListUsersFilter) =>
  withTenant(orgId, async (tx) => {
    const where = inOrg(
      orgId,
      f.includeInactive ? undefined : eq(users.isActive, true),
      f.role ? eq(users.role, f.role) : undefined,
      f.department ? arrayContains(users.departments, [f.department]) : undefined,
      f.search
        ? or(
            ilike(users.email, likePattern(f.search)),
            ilike(users.firstName, likePattern(f.search)),
            ilike(users.lastName, likePattern(f.search))
          )
        : undefined
    );
    const [rows, [total]] = await Promise.all([
      tx.select(publicUserColumns).from(users).where(where).orderBy(asc(users.firstName)).limit(f.limit).offset(f.offset),
      tx.select({ n: count() }).from(users).where(where),
    ]);
    return page(rows, total?.n ?? 0, f);
  });

export const getUser = (orgId: string, userId: string) =>
  withTenant(orgId, async (tx) => {
    const user = await findUser(tx, orgId, userId);
    const assigned = await tx
      .select({ id: roles.id, name: roles.name, permissions: roles.permissions })
      .from(userRoles)
      .innerJoin(roles, eq(roles.id, userRoles.roleId))
      .where(and(eq(userRoles.organizationId, orgId), eq(userRoles.userId, userId)));
    return { ...user, roles: assigned };
  });

const findUser = async (tx: Tx, orgId: string, userId: string) => {
  const [user] = await tx
    .select(publicUserColumns)
    .from(users)
    .where(inOrg(orgId, eq(users.id, userId)))
    .limit(1);
  if (!user) throw notFound("User");
  return user;
};

export interface CreateUserInput {
  email: string;
  password: string;
  firstName: string;
  lastName: string;
  phoneNumber?: string;
  role: Exclude<UserRole, "super_admin">;
  departments?: string[];
}

export const createUser = (orgId: string, input: CreateUserInput) =>
  withTenant(orgId, async (tx) => {
    const passwordHash = await hashPassword(input.password);
    try {
      const [user] = await tx
        .insert(users)
        .values({ ...input, email: input.email.toLowerCase(), organizationId: orgId, passwordHash })
        .returning(publicUserColumns);
      return user!;
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict("A user with this email already exists");
      throw err;
    }
  });

export interface UpdateUserInput {
  firstName?: string;
  lastName?: string;
  phoneNumber?: string | null;
  role?: Exclude<UserRole, "super_admin">;
  departments?: string[];
  isAvailable?: boolean;
  isActive?: boolean;
}

/** Guards that keep at least one active admin in every organization. */
const assertNotLastAdmin = async (tx: Tx, orgId: string, userId: string) => {
  const [row] = await tx
    .select({ n: count() })
    .from(users)
    .where(inOrg(orgId, eq(users.role, "admin"), eq(users.isActive, true), ne(users.id, userId)));
  if ((row?.n ?? 0) === 0) throw badRequest("An organization must keep at least one active admin");
};

export const updateUser = (orgId: string, actorId: string, userId: string, patch: UpdateUserInput) =>
  withTenant(orgId, async (tx) => {
    const current = await findUser(tx, orgId, userId);
    const demoting = current.role === "admin" && patch.role !== undefined && patch.role !== "admin";
    const deactivating = current.role === "admin" && patch.isActive === false;
    if (demoting || deactivating) await assertNotLastAdmin(tx, orgId, userId);
    if (userId === actorId && patch.isActive === false) throw badRequest("You cannot deactivate yourself");

    const [user] = await tx
      .update(users)
      .set(patch)
      .where(inOrg(orgId, eq(users.id, userId)))
      .returning(publicUserColumns);
    return user!;
  });

export const deleteUser = (orgId: string, actorId: string, userId: string) =>
  withTenant(orgId, async (tx) => {
    if (userId === actorId) throw badRequest("You cannot delete yourself");
    const current = await findUser(tx, orgId, userId);
    if (current.role === "admin") await assertNotLastAdmin(tx, orgId, userId);
    await tx
      .update(users)
      .set({ deletedAt: new Date(), isActive: false })
      .where(inOrg(orgId, eq(users.id, userId)));
  });

/** Replaces the custom roles assigned to a user. Every role id must belong to the organization. */
export const setUserRoles = (orgId: string, userId: string, roleIds: string[]) =>
  withTenant(orgId, async (tx) => {
    await findUser(tx, orgId, userId);
    const unique = [...new Set(roleIds)];
    if (unique.length) {
      const found = await tx
        .select({ id: roles.id })
        .from(roles)
        .where(and(eq(roles.organizationId, orgId), inArray(roles.id, unique)));
      if (found.length !== unique.length) throw badRequest("One or more roles do not exist");
    }
    await tx.delete(userRoles).where(and(eq(userRoles.organizationId, orgId), eq(userRoles.userId, userId)));
    if (unique.length) {
      await tx.insert(userRoles).values(unique.map((roleId) => ({ organizationId: orgId, userId, roleId })));
    }
  });

export const changeOwnPassword = (orgId: string, userId: string, currentPassword: string, newPassword: string) =>
  withTenant(orgId, async (tx) => {
    const [user] = await tx
      .select({ passwordHash: users.passwordHash })
      .from(users)
      .where(inOrg(orgId, eq(users.id, userId)));
    if (!user || !(await verifyPassword(currentPassword, user.passwordHash))) {
      throw forbidden("Current password is incorrect");
    }
    await tx
      .update(users)
      .set({ passwordHash: await hashPassword(newPassword) })
      .where(inOrg(orgId, eq(users.id, userId)));
  });
