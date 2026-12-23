import { and, eq, isNull, sql } from "drizzle-orm";
import type { Industry } from "../../config/industries";
import { signAccessToken } from "../../core/auth/tokens";
import type { FeatureKey } from "../../core/features";
import { withSystem } from "../../db/tenant";
import { conflict, forbidden, isUniqueViolation, unauthorized } from "../../lib/errors";
import { createOrganization, toPublic } from "../organizations/organizations.service";
import { organizations } from "../organizations/organizations.schema";
import { users } from "./identity.schema";
import { hashPassword, publicUserColumns, verifyPassword } from "./users.service";

export interface SignupInput {
  organization: {
    name: string;
    industry: Industry;
    features: FeatureKey[];
    timezone?: string;
  };
  admin: {
    email: string;
    password: string;
    firstName: string;
    lastName: string;
    phoneNumber?: string;
  };
}

/**
 * Self-service sign-up: creates the organization with the chosen features and
 * its first admin in one transaction.
 */
export const signup = async (input: SignupInput) => {
  const passwordHash = await hashPassword(input.admin.password);
  const email = input.admin.email.toLowerCase();
  try {
    const result = await withSystem(async (tx) => {
      const [existing] = await tx
        .select({ id: users.id })
        .from(users)
        .where(sql`lower(${users.email}) = ${email}`)
        .limit(1);
      if (existing) throw conflict("An account with this email already exists");

      const { organization, webhookKey } = await createOrganization(tx, {
        ...input.organization,
        contactEmail: email,
      });
      const [admin] = await tx
        .insert(users)
        .values({
          organizationId: organization.id,
          email,
          passwordHash,
          firstName: input.admin.firstName,
          lastName: input.admin.lastName,
          phoneNumber: input.admin.phoneNumber,
          role: "admin",
          departments: organization.featureSettings.customerService.departments.map((d) => d.key),
        })
        .returning(publicUserColumns);
      await tx.update(organizations).set({ createdById: admin!.id }).where(eq(organizations.id, organization.id));
      return { organization, admin: admin!, webhookKey };
    });
    return {
      token: signAccessToken(result.admin.id),
      user: result.admin,
      organization: toPublic(result.organization),
    };
  } catch (err) {
    if (isUniqueViolation(err)) throw conflict("An account with this email already exists");
    throw err;
  }
};

// Compared against when the email is unknown so response time does not reveal which emails exist.
let dummyHash: Promise<string> | undefined;
const getDummyHash = () => (dummyHash ??= hashPassword("timing-equalizer-not-a-real-password"));

export const login = async (emailInput: string, password: string) => {
  const email = emailInput.toLowerCase();
  const found = await withSystem(async (tx) => {
    const [row] = await tx
      .select({ ...publicUserColumns, passwordHash: users.passwordHash, orgStatus: organizations.status })
      .from(users)
      .leftJoin(organizations, eq(organizations.id, users.organizationId))
      .where(and(sql`lower(${users.email}) = ${email}`, isNull(users.deletedAt)))
      .limit(1);
    return row;
  });

  const ok = await verifyPassword(password, found?.passwordHash ?? (await getDummyHash()));
  if (!found || !ok) throw unauthorized("Invalid email or password");
  if (!found.isActive) throw forbidden("This account is disabled");
  if (found.role !== "super_admin" && found.orgStatus !== "active") {
    throw forbidden("This organization is suspended. Contact support.");
  }

  await withSystem((tx) => tx.update(users).set({ lastLoginAt: new Date() }).where(eq(users.id, found.id)));
  const { passwordHash: _hash, orgStatus: _status, ...user } = found;
  return { token: signAccessToken(user.id), user };
};
