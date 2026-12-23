import { eq, sql } from "drizzle-orm";
import { env } from "../../config/env";
import type { Industry } from "../../config/industries";
import { defaultFeatureSettings, FEATURES, type FeatureKey, type FeatureSettings } from "../../core/features";
import { withSystem, withTenant, type Tx } from "../../db/tenant";
import { decryptSecret, encryptSecret, randomToken, safeEqual } from "../../lib/crypto";
import { badRequest, notFound } from "../../lib/errors";
import { deepMerge } from "../../lib/objects";
import { organizations, type Organization, type OrganizationSecrets } from "./organizations.schema";

/** Organization as returned by the API: secrets removed. */
export type PublicOrganization = Omit<Organization, "secrets">;

export const toPublic = ({ secrets: _secrets, ...org }: Organization): PublicOrganization => org;

const slugify = (name: string) =>
  name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "org";

export interface CreateOrganizationInput {
  name: string;
  industry: Industry;
  features: FeatureKey[];
  contactEmail?: string;
  timezone?: string;
}

/**
 * Creates an organization with industry defaults for every feature (enabled
 * or not, so turning a feature on later needs no setup step). Must run in a
 * system transaction because the tenant does not exist yet.
 * Returns the plaintext webhook key once; only its ciphertext is stored.
 */
export const createOrganization = async (
  tx: Tx,
  input: CreateOrganizationInput
): Promise<{ organization: Organization; webhookKey: string }> => {
  const base = slugify(input.name);
  const [taken] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(organizations)
    .where(eq(organizations.slug, base));
  const slug =
    taken && taken.n > 0
      ? `${base}-${randomToken(3)
          .toLowerCase()
          .replace(/[^a-z0-9]/g, "")}`
      : base;

  const webhookKey = randomToken(32);
  const [organization] = await tx
    .insert(organizations)
    .values({
      name: input.name,
      slug,
      industry: input.industry,
      contactEmail: input.contactEmail,
      timezone: input.timezone ?? "UTC",
      publicKey: `pk_${randomToken(18)}`,
      enabledFeatures: [...new Set(input.features)],
      featureSettings: defaultFeatureSettings(input.industry),
      secrets: { webhookKey: encryptSecret(webhookKey) },
    })
    .returning();
  if (!organization) throw new Error("Failed to create organization");
  return { organization, webhookKey };
};

const loadForUpdate = async (tx: Tx, organizationId: string): Promise<Organization> => {
  const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId)).for("update").limit(1);
  if (!org) throw notFound("Organization");
  return org;
};

export const getOrganization = (organizationId: string): Promise<PublicOrganization> =>
  withTenant(organizationId, async (tx) => {
    const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId)).limit(1);
    if (!org) throw notFound("Organization");
    return toPublic(org);
  });

export interface ProfilePatch {
  name?: string;
  contactEmail?: string | null;
  timezone?: string;
}

export const updateProfile = (organizationId: string, patch: ProfilePatch) =>
  withTenant(organizationId, async (tx) => {
    const [org] = await tx.update(organizations).set(patch).where(eq(organizations.id, organizationId)).returning();
    if (!org) throw notFound("Organization");
    return toPublic(org);
  });

export const setFeatureEnabled = (organizationId: string, feature: FeatureKey, enabled: boolean) =>
  withTenant(organizationId, async (tx) => {
    const org = await loadForUpdate(tx, organizationId);
    const set = new Set(org.enabledFeatures);
    if (enabled) set.add(feature);
    else set.delete(feature);
    const [updated] = await tx
      .update(organizations)
      .set({ enabledFeatures: [...set] })
      .where(eq(organizations.id, organizationId))
      .returning();
    return toPublic(updated!);
  });

/**
 * Merges a partial settings patch into the feature's current settings and
 * validates the result as a whole (cross-field rules included).
 */
export const updateFeatureSettings = <K extends FeatureKey>(
  organizationId: string,
  feature: K,
  patch: unknown
): Promise<FeatureSettings[K]> =>
  withTenant(organizationId, async (tx) => {
    const org = await loadForUpdate(tx, organizationId);
    const merged = deepMerge(org.featureSettings[feature], patch);
    const result = FEATURES[feature].settingsSchema.safeParse(merged);
    if (!result.success) {
      throw badRequest(
        `Invalid ${FEATURES[feature].label} settings`,
        result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }))
      );
    }
    const featureSettings = { ...org.featureSettings, [feature]: result.data };
    await tx.update(organizations).set({ featureSettings }).where(eq(organizations.id, organizationId));
    return result.data;
  });

/* ---------------------------------- Secrets -------------------------------- */

export type SecretName = Exclude<keyof OrganizationSecrets, "webhookKey">;
export const SECRET_NAMES: SecretName[] = ["calApiKey"];

export const setSecret = (organizationId: string, name: SecretName, value: string | null) =>
  withTenant(organizationId, async (tx) => {
    const org = await loadForUpdate(tx, organizationId);
    const secrets: OrganizationSecrets = { ...org.secrets };
    if (value) secrets[name] = encryptSecret(value);
    else delete secrets[name];
    await tx.update(organizations).set({ secrets }).where(eq(organizations.id, organizationId));
  });

/** Which secrets are configured, without revealing them. */
export const secretStatus = (organizationId: string) =>
  withTenant(organizationId, async (tx) => {
    const [org] = await tx
      .select({ secrets: organizations.secrets })
      .from(organizations)
      .where(eq(organizations.id, organizationId));
    return Object.fromEntries(SECRET_NAMES.map((n) => [n, Boolean(org?.secrets[n])])) as Record<SecretName, boolean>;
  });

export const getSecret = async (tx: Tx, organizationId: string, name: keyof OrganizationSecrets) => {
  const [org] = await tx
    .select({ secrets: organizations.secrets })
    .from(organizations)
    .where(eq(organizations.id, organizationId));
  const stored = org?.secrets[name];
  return stored ? decryptSecret(stored) : undefined;
};

/* --------------------------------- Webhooks -------------------------------- */

/** Base URL for this organization's inbound webhooks; modules append their own paths. */
export const webhookBaseUrl = (organizationId: string, webhookKey: string) =>
  `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/api/webhooks/${organizationId}/${webhookKey}`;

export const getWebhookBaseUrl = (tx: Tx, organizationId: string) =>
  getSecret(tx, organizationId, "webhookKey").then((key) => {
    if (!key) throw new Error(`Organization ${organizationId} has no webhook key`);
    return webhookBaseUrl(organizationId, key);
  });

export const rotateWebhookKey = (organizationId: string) =>
  withTenant(organizationId, async (tx) => {
    const org = await loadForUpdate(tx, organizationId);
    const webhookKey = randomToken(32);
    await tx
      .update(organizations)
      .set({ secrets: { ...org.secrets, webhookKey: encryptSecret(webhookKey) } })
      .where(eq(organizations.id, organizationId));
    return webhookBaseUrl(organizationId, webhookKey);
  });

/**
 * Resolves the organization a webhook call belongs to. Returns null for an
 * unknown organization, a wrong key or a suspended organization, so callers
 * respond identically in every failure case.
 */
export const verifyWebhookKey = async (organizationId: string, key: string): Promise<Organization | null> =>
  withSystem(async (tx) => {
    const [org] = await tx.select().from(organizations).where(eq(organizations.id, organizationId)).limit(1);
    const stored = org?.secrets.webhookKey;
    if (!org || !stored || org.status !== "active") return null;
    return safeEqual(decryptSecret(stored), key) ? org : null;
  });

/** Resolves an organization from the chat widget's public key. */
export const findByPublicKey = async (publicKey: string): Promise<Organization | null> =>
  withSystem(async (tx) => {
    const [org] = await tx.select().from(organizations).where(eq(organizations.publicKey, publicKey)).limit(1);
    return org && org.status === "active" ? org : null;
  });
