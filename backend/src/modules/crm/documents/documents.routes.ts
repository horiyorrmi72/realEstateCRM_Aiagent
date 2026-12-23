import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import { tenantOf } from "../../../core/auth/context";
import { assertReferencesInTenant } from "../../../core/crud";
import { body, idParam, query } from "../../../core/http";
import { withTenant } from "../../../db/tenant";
import { buildKey, storage } from "../../../integrations/storage";
import { badRequest, notFound } from "../../../lib/errors";
import { logger } from "../../../lib/logger";
import { contactRef, leadRef, optionalUuid } from "../shared";
import { documentFolders, documents } from "./documents.schema";
import { outer } from "../../../db/sql";

const MAX_FILE_BYTES = 25 * 1024 * 1024;
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_FILE_BYTES, files: 10 } });

export const documentsRouter = Router();

documentsRouter.get("/folders", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const rows = await withTenant(organizationId, (tx) =>
    tx
      .select({
        id: documentFolders.id,
        name: documentFolders.name,
        createdAt: documentFolders.createdAt,
        fileCount: sql<number>`(select count(*)::int from ${documents} d where d.folder_id = ${outer("document_folders")} and d.deleted_at is null)`,
      })
      .from(documentFolders)
      .where(eq(documentFolders.organizationId, organizationId))
      .orderBy(asc(documentFolders.name))
  );
  res.json({ data: rows });
});

const folderFor = async (orgId: string, userId: string, name: string) =>
  withTenant(orgId, async (tx) => {
    await tx.insert(documentFolders).values({ organizationId: orgId, name, createdById: userId }).onConflictDoNothing();
    const [folder] = await tx
      .select()
      .from(documentFolders)
      .where(and(eq(documentFolders.organizationId, orgId), sql`lower(${documentFolders.name}) = lower(${name})`));
    return folder!;
  });

const documentColumns = {
  id: documents.id,
  folderId: documents.folderId,
  fileName: documents.fileName,
  mimeType: documents.mimeType,
  sizeBytes: documents.sizeBytes,
  contactId: documents.contactId,
  leadId: documents.leadId,
  createdById: documents.createdById,
  createdAt: documents.createdAt,
};

documentsRouter.get("/", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const f = query(req, z.object({ folderId: z.uuid().optional(), contactId: z.uuid().optional(), leadId: z.uuid().optional() }));
  const rows = await withTenant(organizationId, (tx) =>
    tx
      .select(documentColumns)
      .from(documents)
      .where(
        and(
          eq(documents.organizationId, organizationId),
          isNull(documents.deletedAt),
          f.folderId ? eq(documents.folderId, f.folderId) : undefined,
          f.contactId ? eq(documents.contactId, f.contactId) : undefined,
          f.leadId ? eq(documents.leadId, f.leadId) : undefined
        )
      )
      .orderBy(desc(documents.createdAt))
      .limit(1000)
  );
  res.json({ data: rows });
});

/** multipart/form-data: files[] plus folderName, optional contactId / leadId. */
documentsRouter.post("/", upload.array("files", 10), async (req, res) => {
  const { organizationId, userId } = tenantOf(req);
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  if (!files.length) throw badRequest("Attach at least one file in the 'files' field");
  const meta = body(
    req,
    z.object({ folderName: z.string().trim().min(1).max(120), contactId: optionalUuid, leadId: optionalUuid })
  );
  await withTenant(organizationId, (tx) => assertReferencesInTenant(tx, organizationId, meta, [contactRef, leadRef]));
  const folder = await folderFor(organizationId, userId, meta.folderName);

  const stored: string[] = [];
  try {
    const values: (typeof documents.$inferInsert)[] = [];
    for (const file of files) {
      const storageKey = buildKey("private", organizationId, "documents", file.originalname);
      await storage.put(storageKey, file.buffer);
      stored.push(storageKey);
      values.push({
        organizationId,
        folderId: folder.id,
        fileName: file.originalname.slice(0, 255),
        storageKey,
        mimeType: file.mimetype,
        sizeBytes: file.size,
        contactId: meta.contactId ?? null,
        leadId: meta.leadId ?? null,
        createdById: userId,
      });
    }
    const rows = await withTenant(organizationId, (tx) => tx.insert(documents).values(values).returning(documentColumns));
    res.status(201).json({ data: rows });
  } catch (err) {
    // Don't leave orphaned files when the database write fails.
    await Promise.allSettled(stored.map((k) => storage.delete(k)));
    throw err;
  }
});

const loadDocument = (orgId: string, id: string) =>
  withTenant(orgId, async (tx) => {
    const [doc] = await tx
      .select()
      .from(documents)
      .where(and(eq(documents.organizationId, orgId), eq(documents.id, id), isNull(documents.deletedAt)));
    if (!doc) throw notFound("Document");
    return doc;
  });

documentsRouter.get("/:id/download", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const doc = await loadDocument(organizationId, idParam(req));
  res.setHeader("Content-Type", doc.mimeType ?? "application/octet-stream");
  res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(doc.fileName)}`);
  res.setHeader("X-Content-Type-Options", "nosniff");
  const stream = storage.read(doc.storageKey);
  stream.on("error", (err) => {
    logger.error("Document stream failed", { err, documentId: doc.id });
    if (!res.headersSent) res.status(404).json({ error: { code: "not_found", message: "File missing" } });
    else res.destroy();
  });
  stream.pipe(res);
});

/** Link a document to a contact and/or lead. */
documentsRouter.patch("/:id", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const patch = body(req, z.object({ contactId: optionalUuid, leadId: optionalUuid }).strict());
  const id = idParam(req);
  const row = await withTenant(organizationId, async (tx) => {
    await assertReferencesInTenant(tx, organizationId, patch, [contactRef, leadRef]);
    const [updated] = await tx
      .update(documents)
      .set(patch)
      .where(and(eq(documents.organizationId, organizationId), eq(documents.id, id), isNull(documents.deletedAt)))
      .returning(documentColumns);
    return updated;
  });
  if (!row) throw notFound("Document");
  res.json({ data: row });
});

documentsRouter.delete("/:id", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const doc = await loadDocument(organizationId, idParam(req));
  await withTenant(organizationId, (tx) =>
    tx.delete(documents).where(and(eq(documents.organizationId, organizationId), eq(documents.id, doc.id)))
  );
  await storage.delete(doc.storageKey).catch((err) => logger.warn("Failed to delete file", { err, key: doc.storageKey }));
  res.status(204).end();
});
