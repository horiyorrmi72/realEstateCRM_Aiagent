import type { Request } from "express";
import { forbidden, unauthorized } from "../../lib/errors";
import type { Organization } from "../../modules/organizations/organizations.schema";
import type { UserRole } from "../../modules/identity/identity.schema";

/** Organization fields every authenticated request carries (secrets excluded). */
export type OrganizationContext = Pick<
  Organization,
  "id" | "name" | "slug" | "industry" | "status" | "plan" | "timezone" | "enabledFeatures" | "featureSettings"
>;

export interface AuthContext {
  userId: string;
  email: string;
  role: UserRole;
  /** Organization the request acts within; null for a super admin outside any tenant. */
  organization: OrganizationContext | null;
  /** True when a super admin acts inside an organization via X-Organization-Id. */
  impersonating: boolean;
}

/** AuthContext narrowed to a request that is acting inside an organization. */
export interface TenantContext extends AuthContext {
  organization: OrganizationContext;
  organizationId: string;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      auth?: AuthContext;
    }
  }
}

export const authOf = (req: Request): AuthContext => {
  if (!req.auth) throw unauthorized();
  return req.auth;
};

/** The tenant a request acts for. Throws if the request has no organization. */
export const tenantOf = (req: Request): TenantContext => {
  const auth = authOf(req);
  if (!auth.organization) {
    throw forbidden("This endpoint acts on an organization; super admins must send X-Organization-Id");
  }
  return { ...auth, organization: auth.organization, organizationId: auth.organization.id };
};
