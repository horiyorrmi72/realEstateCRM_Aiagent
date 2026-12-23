import { Router } from "express";
import { z } from "zod";
import { tenantOf } from "../../core/auth/context";
import { requireRole } from "../../core/auth/middleware";
import { FEATURE_KEYS, FEATURES } from "../../core/features";
import { body, params } from "../../core/http";
import * as service from "./organizations.service";

/**
 * /api/organization: the signed-in user's organization. Reads are open to
 * members; changes require an organization admin.
 */
export const organizationsRouter = Router();
const adminOnly = requireRole("admin");

organizationsRouter.get("/", async (req, res) => {
  const { organizationId } = tenantOf(req);
  res.json({ data: await service.getOrganization(organizationId) });
});

const profileSchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    contactEmail: z.email().nullable(),
    timezone: z.string().refine((tz) => {
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: tz });
        return true;
      } catch {
        return false;
      }
    }, "Unknown IANA timezone"),
  })
  .partial();

organizationsRouter.patch("/", adminOnly, async (req, res) => {
  const { organizationId } = tenantOf(req);
  res.json({ data: await service.updateProfile(organizationId, body(req, profileSchema)) });
});

/** Catalog of features with this organization's opt-in state. */
organizationsRouter.get("/features", async (req, res) => {
  const { organization } = tenantOf(req);
  res.json({
    data: FEATURE_KEYS.map((key) => ({
      key,
      label: FEATURES[key].label,
      description: FEATURES[key].description,
      enabled: organization.enabledFeatures.includes(key),
    })),
  });
});

const featureParams = z.object({ feature: z.enum(FEATURE_KEYS) });

organizationsRouter.put("/features/:feature", adminOnly, async (req, res) => {
  const { organizationId } = tenantOf(req);
  const { feature } = params(req, featureParams);
  const { enabled } = body(req, z.object({ enabled: z.boolean() }));
  res.json({ data: await service.setFeatureEnabled(organizationId, feature, enabled) });
});

organizationsRouter.get("/features/:feature/settings", async (req, res) => {
  const { organization } = tenantOf(req);
  const { feature } = params(req, featureParams);
  res.json({ data: organization.featureSettings[feature] });
});

/** Partial update; the merged result is validated as a whole. */
organizationsRouter.patch("/features/:feature/settings", adminOnly, async (req, res) => {
  const { organizationId } = tenantOf(req);
  const { feature } = params(req, featureParams);
  res.json({ data: await service.updateFeatureSettings(organizationId, feature, req.body ?? {}) });
});

organizationsRouter.get("/secrets", adminOnly, async (req, res) => {
  const { organizationId } = tenantOf(req);
  res.json({ data: await service.secretStatus(organizationId) });
});

organizationsRouter.put("/secrets/:name", adminOnly, async (req, res) => {
  const { organizationId } = tenantOf(req);
  const { name } = params(req, z.object({ name: z.enum(service.SECRET_NAMES as [service.SecretName]) }));
  const { value } = body(req, z.object({ value: z.string().min(1).max(4000).nullable() }));
  await service.setSecret(organizationId, name, value);
  res.status(204).end();
});

/** Rotates the key in all webhook URLs; returns the new base URL once. */
organizationsRouter.post("/webhook-key/rotate", adminOnly, async (req, res) => {
  const { organizationId } = tenantOf(req);
  res.json({ data: { webhookBaseUrl: await service.rotateWebhookKey(organizationId) } });
});
