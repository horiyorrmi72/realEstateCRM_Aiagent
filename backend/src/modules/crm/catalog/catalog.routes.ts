import { and, eq, isNull } from "drizzle-orm";
import multer from "multer";
import { z } from "zod";
import { tenantOf } from "../../../core/auth/context";
import { crudRouter } from "../../../core/crud";
import { body, idParam, query } from "../../../core/http";
import { withTenant } from "../../../db/tenant";
import { buildKey, storage } from "../../../integrations/storage";
import { badRequest, notFound } from "../../../lib/errors";
import { logger } from "../../../lib/logger";
import { customFields, optionalText } from "../shared";
import { catalogItems, type CatalogMedia } from "./catalog.schema";

/**
 * Catalog: what the organization sells (properties, products, plans, services).
 * Industry-specific fields go in `attributes`.
 */
const MEDIA_KINDS = ["photo", "video", "floor_plan", "document", "other"] as const;
const ALLOWED_MEDIA = /^(image\/(jpeg|png|webp|gif|avif)|video\/(mp4|webm|quicktime)|application\/pdf)$/;

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024, files: 10 },
  fileFilter: (_req, file, cb) => cb(null, ALLOWED_MEDIA.test(file.mimetype)),
});

const { router: catalogRouter, service: catalogService } = crudRouter({
  table: catalogItems,
  entity: "Catalog item",
  createSchema: z.object({
    name: z.string().trim().min(1).max(300),
    category: optionalText(100),
    description: optionalText(20000),
    status: z.string().trim().min(1).max(50).default("active"),
    price: z.coerce
      .number()
      .nonnegative()
      .max(1e12)
      .nullable()
      .optional()
      .transform((v) => (v == null ? v : v.toFixed(2))),
    currency: z.string().trim().length(3).toUpperCase().default("USD"),
    sku: optionalText(100),
    attributes: customFields,
  }),
  searchColumns: [catalogItems.name, catalogItems.sku, catalogItems.description],
  filters: { status: catalogItems.status, category: catalogItems.category },
});

/** multipart/form-data: files[] (images, videos, PDFs) with ?kind=photo|video|floor_plan|document|other */
catalogRouter.post("/:id/media", upload.array("files", 10), async (req, res) => {
  const { organizationId } = tenantOf(req);
  const id = idParam(req);
  const { kind } = query(req, z.object({ kind: z.enum(MEDIA_KINDS).default("photo") }));
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  if (!files.length) throw badRequest("Attach image, video or PDF files in the 'files' field");
  await catalogService.get(organizationId, id);

  const added: CatalogMedia[] = [];
  for (const file of files) {
    const storageKey = buildKey("public", organizationId, "catalog", file.originalname);
    await storage.put(storageKey, file.buffer);
    added.push({
      kind,
      storageKey,
      url: storage.publicUrl(storageKey),
      fileName: file.originalname.slice(0, 255),
      uploadedAt: new Date().toISOString(),
    });
  }
  const item = await withTenant(organizationId, async (tx) => {
    const [current] = await tx
      .select({ media: catalogItems.media })
      .from(catalogItems)
      .where(and(eq(catalogItems.organizationId, organizationId), eq(catalogItems.id, id), isNull(catalogItems.deletedAt)))
      .for("update");
    if (!current) throw notFound("Catalog item");
    const [updated] = await tx
      .update(catalogItems)
      .set({ media: [...current.media, ...added] })
      .where(and(eq(catalogItems.organizationId, organizationId), eq(catalogItems.id, id)))
      .returning();
    return updated!;
  });
  res.status(201).json({ data: item });
});

catalogRouter.delete("/:id/media", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const id = idParam(req);
  const { url } = body(req, z.object({ url: z.url() }));
  const removed = await withTenant(organizationId, async (tx) => {
    const [current] = await tx
      .select({ media: catalogItems.media })
      .from(catalogItems)
      .where(and(eq(catalogItems.organizationId, organizationId), eq(catalogItems.id, id), isNull(catalogItems.deletedAt)))
      .for("update");
    if (!current) throw notFound("Catalog item");
    const target = current.media.find((m) => m.url === url);
    if (!target) throw notFound("Media");
    await tx
      .update(catalogItems)
      .set({ media: current.media.filter((m) => m !== target) })
      .where(and(eq(catalogItems.organizationId, organizationId), eq(catalogItems.id, id)));
    return target;
  });
  await storage.delete(removed.storageKey).catch((err) => logger.warn("Failed to delete media", { err }));
  res.status(204).end();
});

export { catalogRouter, catalogService };
