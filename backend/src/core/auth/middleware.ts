import { and, eq, isNull } from "drizzle-orm";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { z } from "zod";
import { withSystem } from "../../db/tenant";
import { forbidden, notFound, unauthorized } from "../../lib/errors";
import { users, type UserRole } from "../../modules/identity/identity.schema";
import { organizations } from "../../modules/organizations/organizations.schema";
import type { FeatureKey } from "../features";
import { FEATURES } from "../features";
import type { OrganizationContext } from "./context";
import { authOf, tenantOf } from "./context";
import { verifyAccessToken } from "./tokens";

const orgColumns = {
  id: organizations.id,
  name: organizations.name,
  slug: organizations.slug,
  industry: organizations.industry,
  status: organizations.status,
  plan: organizations.plan,
  timezone: organizations.timezone,
  enabledFeatures: organizations.enabledFeatures,
  featureSettings: organizations.featureSettings,
};

const extractToken = (req: Request): string | undefined => {
  const header = req.headers.authorization;
  if (header?.startsWith("Bearer ")) return header.slice(7).trim();
  // Legacy header used by the original frontend.
  const legacy = req.headers.token;
  return typeof legacy === "string" && legacy ? legacy : undefined;
};

const uuid = z.uuid();

/**
 * Authenticates the bearer token and attaches req.auth. The user and their
 * organization are re-read every request, so suspensions and deactivations
 * apply immediately.
 *
 * Super admins may act inside an organization by sending X-Organization-Id.
 */
export const authenticate: RequestHandler = async (req: Request, _res: Response, next: NextFunction) => {
  const token = extractToken(req);
  if (!token) throw unauthorized();
  const { userId } = verifyAccessToken(token);

  const impersonateHeader = req.headers["x-organization-id"];
  const impersonateId = typeof impersonateHeader === "string" ? impersonateHeader : undefined;

  const { user, organization } = await withSystem(async (tx) => {
    const [row] = await tx
      .select({
        id: users.id,
        email: users.email,
        role: users.role,
        isActive: users.isActive,
        organizationId: users.organizationId,
      })
      .from(users)
      .where(and(eq(users.id, userId), isNull(users.deletedAt)))
      .limit(1);
    if (!row) return { user: undefined, organization: undefined };

    let orgId = row.organizationId;
    if (row.role === "super_admin" && impersonateId) {
      if (!uuid.safeParse(impersonateId).success) throw notFound("Organization");
      orgId = impersonateId;
    }
    if (!orgId) return { user: row, organization: null };

    const [org] = await tx.select(orgColumns).from(organizations).where(eq(organizations.id, orgId)).limit(1);
    if (!org) throw notFound("Organization");
    return { user: row, organization: org as OrganizationContext };
  });

  if (!user || !user.isActive) throw unauthorized("Account is disabled or no longer exists");
  if (organization && organization.status !== "active" && user.role !== "super_admin") {
    throw forbidden("This organization is suspended. Contact support.");
  }

  req.auth = {
    userId: user.id,
    email: user.email,
    role: user.role,
    organization,
    impersonating: user.role === "super_admin" && Boolean(organization),
  };
  next();
};

/** Requires the request to act inside an organization. */
export const requireOrganization: RequestHandler = (req, _res, next) => {
  tenantOf(req);
  next();
};

/**
 * Allows the listed roles. Super admins pass every role check, since they
 * operate the platform and support tenants.
 */
export const requireRole =
  (...allowed: UserRole[]): RequestHandler =>
  (req, _res, next) => {
    const { role } = authOf(req);
    if (role !== "super_admin" && !allowed.includes(role)) throw forbidden();
    next();
  };

/** Blocks the route unless the organization has opted into the feature. */
export const requireFeature =
  (feature: FeatureKey): RequestHandler =>
  (req, _res, next) => {
    const { organization } = tenantOf(req);
    if (!organization.enabledFeatures.includes(feature)) {
      throw forbidden(`${FEATURES[feature].label} is not enabled for this organization`);
    }
    next();
  };
