import { and, count, desc, eq, ilike, isNull, or, sql } from "drizzle-orm";
import { Router } from "express";
import { z } from "zod";
import { requireRole } from "../../core/auth/middleware";
import { FEATURE_KEYS } from "../../core/features";
import { body, idParam, likePattern, page, paginationSchema, query } from "../../core/http";
import { withSystem } from "../../db/tenant";
import { notFound } from "../../lib/errors";
import { logger } from "../../lib/logger";
import { authOf } from "../../core/auth/context";
import { subscriptions } from "../billing/billing.schema";
import { users } from "../identity/identity.schema";
import { organizations } from "../organizations/organizations.schema";
import { setFeatureEnabled, toPublic } from "../organizations/organizations.service";
import { outer } from "../../db/sql";

/**
 * /api/platform: super-admin operations across all tenants. These are the
 * only routes that read across organizations, so every one runs as system
 * and every change is logged with the acting admin.
 * To act *inside* a tenant (support), call the normal API with X-Organization-Id.
 */
export const platformRouter = Router();
platformRouter.use(requireRole("super_admin"));

platformRouter.get("/organizations", async (req, res) => {
  const q = query(
    req,
    paginationSchema.extend({ search: z.string().trim().min(1).optional(), status: z.enum(["active", "suspended"]).optional() })
  );
  const where = and(
    q.status ? eq(organizations.status, q.status) : undefined,
    q.search ? or(ilike(organizations.name, likePattern(q.search)), ilike(organizations.slug, likePattern(q.search))) : undefined
  );
  const result = await withSystem(async (tx) => {
    const memberCount = sql<number>`(select count(*)::int from ${users} u where u.organization_id = ${outer("organizations")} and u.deleted_at is null)`;
    const [rows, [total]] = await Promise.all([
      tx
        .select({
          id: organizations.id,
          name: organizations.name,
          slug: organizations.slug,
          industry: organizations.industry,
          status: organizations.status,
          plan: organizations.plan,
          enabledFeatures: organizations.enabledFeatures,
          contactEmail: organizations.contactEmail,
          members: memberCount,
          subscriptionStatus: subscriptions.status,
          currentPeriodEnd: subscriptions.currentPeriodEnd,
          createdAt: organizations.createdAt,
        })
        .from(organizations)
        .leftJoin(subscriptions, eq(subscriptions.organizationId, organizations.id))
        .where(where)
        .orderBy(desc(organizations.createdAt))
        .limit(q.limit)
        .offset(q.offset),
      tx.select({ n: count() }).from(organizations).where(where),
    ]);
    return page(rows, total?.n ?? 0, q);
  });
  res.json(result);
});

platformRouter.get("/organizations/:id", async (req, res) => {
  const id = idParam(req);
  const data = await withSystem(async (tx) => {
    const [org] = await tx.select().from(organizations).where(eq(organizations.id, id));
    if (!org) throw notFound("Organization");
    const admins = await tx
      .select({
        id: users.id,
        email: users.email,
        firstName: users.firstName,
        lastName: users.lastName,
        lastLoginAt: users.lastLoginAt,
      })
      .from(users)
      .where(and(eq(users.organizationId, id), eq(users.role, "admin"), isNull(users.deletedAt)));
    const [sub] = await tx.select().from(subscriptions).where(eq(subscriptions.organizationId, id));
    return { organization: toPublic(org), admins, subscription: sub ?? null };
  });
  res.json({ data });
});

platformRouter.patch("/organizations/:id", async (req, res) => {
  const id = idParam(req);
  const actor = authOf(req);
  const patch = body(
    req,
    z.object({ status: z.enum(["active", "suspended"]).optional(), plan: z.string().trim().min(1).max(40).optional() }).strict()
  );
  const [org] = await withSystem((tx) => tx.update(organizations).set(patch).where(eq(organizations.id, id)).returning());
  if (!org) throw notFound("Organization");
  logger.info("Platform: organization updated", { organizationId: id, by: actor.userId, patch });
  res.json({ data: toPublic(org) });
});

platformRouter.put("/organizations/:id/features/:feature", async (req, res) => {
  const id = idParam(req);
  const actor = authOf(req);
  const { feature } = z.object({ feature: z.enum(FEATURE_KEYS) }).parse(req.params);
  const { enabled } = body(req, z.object({ enabled: z.boolean() }));
  const org = await setFeatureEnabled(id, feature, enabled);
  logger.info("Platform: feature toggled", { organizationId: id, feature, enabled, by: actor.userId });
  res.json({ data: org });
});

platformRouter.get("/stats", async (_req, res) => {
  const data = await withSystem(async (tx) => {
    const [orgs] = await tx
      .select({
        total: count(),
        active: sql<number>`count(*) filter (where ${organizations.status} = 'active')::int`,
        withLeadQualifier: sql<number>`count(*) filter (where 'leadQualifier' = any(${organizations.enabledFeatures}))::int`,
        withCustomerService: sql<number>`count(*) filter (where 'customerService' = any(${organizations.enabledFeatures}))::int`,
      })
      .from(organizations);
    return { organizations: orgs };
  });
  res.json({ data });
});
