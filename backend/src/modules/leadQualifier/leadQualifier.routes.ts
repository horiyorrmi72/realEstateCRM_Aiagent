import { parse as parseCsv } from "csv-parse/sync";
import { and, count, desc, eq, ilike, inArray, or, sql } from "drizzle-orm";
import { Router } from "express";
import multer from "multer";
import { z } from "zod";
import { tenantOf } from "../../core/auth/context";
import { body, idListSchema, idParam, likePattern, page, paginationSchema, query } from "../../core/http";
import { withSystem, withTenant } from "../../db/tenant";
import { badRequest, conflict, notFound } from "../../lib/errors";
import { leads } from "../crm/leads/leads.schema";
import { getWebhookBaseUrl } from "../organizations/organizations.service";
import { reanalyze } from "./callResults.service";
import { getInboundCall, listInboundCalls } from "./inboundCalls.service";
import { leadQualifications, outboundContactStatus, outboundContacts, qualificationOutcome } from "./leadQualifier.schema";

/** /api/lead-qualifier: dialing queue, call results and qualified leads. */
export const leadQualifierRouter = Router();

const phone = z
  .string()
  .transform((v) => v.replace(/[\s().-]/g, ""))
  .pipe(z.string().regex(/^\+?[1-9]\d{6,14}$/, "Phone must be in international format, e.g. +14155550123"));

const contactInput = z.object({
  name: z.string().trim().max(200).default(""),
  email: z
    .email()
    .transform((e) => e.toLowerCase())
    .nullable()
    .optional(),
  phoneNumber: phone,
});
type ContactInput = z.infer<typeof contactInput>;

/**
 * Inserts contacts into the dialing queue. Rows conflicting with an existing
 * phone/email in this organization are skipped and reported, not errors.
 */
const enqueue = async (orgId: string, userId: string, rows: ContactInput[]) => {
  const seen = new Set<string>();
  const unique = rows.filter((r) => !seen.has(r.phoneNumber) && seen.add(r.phoneNumber));
  const inserted = unique.length
    ? await withTenant(orgId, (tx) =>
        tx
          .insert(outboundContacts)
          .values(unique.map((r) => ({ ...r, organizationId: orgId, createdById: userId })))
          .onConflictDoNothing()
          .returning({ id: outboundContacts.id, phoneNumber: outboundContacts.phoneNumber })
      )
    : [];
  const insertedPhones = new Set(inserted.map((r) => r.phoneNumber));
  return {
    queued: inserted.length,
    skippedDuplicates: rows.filter((r) => !insertedPhones.has(r.phoneNumber)).map((r) => r.phoneNumber),
  };
};

leadQualifierRouter.post("/contacts", async (req, res) => {
  const { organizationId, userId } = tenantOf(req);
  const { contacts } = body(req, z.object({ contacts: z.array(contactInput).min(1).max(5000) }));
  const result = await enqueue(organizationId, userId, contacts);
  if (contacts.length === 1 && !result.queued) throw conflict("A contact with this phone number or email is already queued");
  res.status(201).json({ data: result });
});

const csvUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1 } });

/** CSV with columns name, email, phone (case-insensitive; "phoneNumber" also accepted). */
leadQualifierRouter.post("/contacts/upload", csvUpload.single("file"), async (req, res) => {
  const { organizationId, userId } = tenantOf(req);
  if (!req.file) throw badRequest("Attach a CSV file in the 'file' field");
  let records: Record<string, string>[];
  try {
    records = parseCsv(req.file.buffer, {
      columns: (h: string[]) => h.map((c) => c.trim().toLowerCase()),
      skip_empty_lines: true,
      trim: true,
      bom: true,
    });
  } catch (err) {
    throw badRequest(`Could not parse CSV: ${(err as Error).message}`);
  }
  if (records.length > 20_000) throw badRequest("CSV is limited to 20,000 rows");
  const valid: ContactInput[] = [];
  const errors: { row: number; message: string }[] = [];
  records.forEach((r, i) => {
    const parsed = contactInput.safeParse({
      name: r.name ?? "",
      email: r.email || null,
      phoneNumber: r.phone ?? r.phonenumber ?? r["phone number"] ?? "",
    });
    if (parsed.success) valid.push(parsed.data);
    else errors.push({ row: i + 2, message: parsed.error.issues.map((x) => x.message).join("; ") });
  });
  res.status(201).json({ data: { ...(await enqueue(organizationId, userId, valid)), invalidRows: errors } });
});

leadQualifierRouter.get("/contacts", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const q = query(
    req,
    paginationSchema.extend({
      status: z.enum(outboundContactStatus.enumValues).optional(),
      search: z.string().trim().min(1).optional(),
    })
  );
  const where = and(
    eq(outboundContacts.organizationId, organizationId),
    q.status ? eq(outboundContacts.status, q.status) : undefined,
    q.search
      ? or(
          ilike(outboundContacts.name, likePattern(q.search)),
          ilike(outboundContacts.phoneNumber, likePattern(q.search)),
          ilike(outboundContacts.email, likePattern(q.search))
        )
      : undefined
  );
  const result = await withTenant(organizationId, async (tx) => {
    const [rows, [total]] = await Promise.all([
      tx
        .select({
          id: outboundContacts.id,
          name: outboundContacts.name,
          email: outboundContacts.email,
          phoneNumber: outboundContacts.phoneNumber,
          status: outboundContacts.status,
          attempts: outboundContacts.attempts,
          nextAttemptAt: outboundContacts.nextAttemptAt,
          lastAttemptAt: outboundContacts.lastAttemptAt,
          lastError: outboundContacts.lastError,
          durationSeconds: outboundContacts.durationSeconds,
          summary: outboundContacts.summary,
          createdAt: outboundContacts.createdAt,
        })
        .from(outboundContacts)
        .where(where)
        .orderBy(desc(outboundContacts.createdAt))
        .limit(q.limit)
        .offset(q.offset),
      tx.select({ n: count() }).from(outboundContacts).where(where),
    ]);
    return page(rows, total?.n ?? 0, q);
  });
  res.json(result);
});

leadQualifierRouter.get("/contacts/:id", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const id = idParam(req);
  const data = await withTenant(organizationId, async (tx) => {
    const [contact] = await tx
      .select()
      .from(outboundContacts)
      .where(and(eq(outboundContacts.organizationId, organizationId), eq(outboundContacts.id, id)));
    if (!contact) throw notFound("Contact");
    const [qualification] = await tx
      .select()
      .from(leadQualifications)
      .where(and(eq(leadQualifications.organizationId, organizationId), eq(leadQualifications.outboundContactId, id)));
    return { ...contact, qualification: qualification ?? null };
  });
  res.json({ data });
});

/** Puts a contact back in the queue to be dialed now (e.g. a no-answer lead). */
leadQualifierRouter.post("/contacts/:id/retry", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const [row] = await withTenant(organizationId, (tx) =>
    tx
      .update(outboundContacts)
      .set({ status: "pending", attempts: 0, nextAttemptAt: new Date(), lastError: null })
      .where(
        and(
          eq(outboundContacts.organizationId, organizationId),
          eq(outboundContacts.id, idParam(req)),
          inArray(outboundContacts.status, ["no_answer", "failed", "retry_scheduled"])
        )
      )
      .returning({ id: outboundContacts.id })
  );
  if (!row) throw badRequest("Only no-answer, failed or scheduled contacts can be retried");
  res.status(204).end();
});

leadQualifierRouter.post("/contacts/:id/reanalyze", async (req, res) => {
  const { organization } = tenantOf(req);
  const row = await reanalyze(organization, idParam(req));
  if (!row) throw badRequest("Only completed calls can be analyzed");
  res.json({ data: row });
});

leadQualifierRouter.post("/contacts/bulk-delete", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const { ids } = body(req, idListSchema);
  const rows = await withTenant(organizationId, (tx) =>
    tx
      .delete(outboundContacts)
      .where(and(eq(outboundContacts.organizationId, organizationId), inArray(outboundContacts.id, ids)))
      .returning({ id: outboundContacts.id })
  );
  res.json({ data: { deleted: rows.length } });
});

/* ------------------------------ Qualifications ----------------------------- */

leadQualifierRouter.get("/qualifications", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const q = query(
    req,
    paginationSchema.extend({
      outcome: z.enum(qualificationOutcome.enumValues).optional(),
      minScore: z.coerce.number().int().min(1).max(10).optional(),
      callBackRequested: z.stringbool().optional(),
    })
  );
  const where = and(
    eq(leadQualifications.organizationId, organizationId),
    q.outcome ? eq(leadQualifications.outcome, q.outcome) : undefined,
    q.minScore ? sql`${leadQualifications.qualityScore} >= ${q.minScore}` : undefined,
    q.callBackRequested !== undefined ? eq(leadQualifications.callBackRequested, q.callBackRequested) : undefined
  );
  const result = await withTenant(organizationId, async (tx) => {
    const [rows, [total]] = await Promise.all([
      tx
        .select()
        .from(leadQualifications)
        .where(where)
        .orderBy(desc(leadQualifications.createdAt))
        .limit(q.limit)
        .offset(q.offset),
      tx.select({ n: count() }).from(leadQualifications).where(where),
    ]);
    return page(rows, total?.n ?? 0, q);
  });
  res.json(result);
});

leadQualifierRouter.post("/qualifications/bulk-delete", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const { ids } = body(req, idListSchema);
  const rows = await withTenant(organizationId, (tx) =>
    tx
      .delete(leadQualifications)
      .where(and(eq(leadQualifications.organizationId, organizationId), inArray(leadQualifications.id, ids)))
      .returning({ id: leadQualifications.id })
  );
  res.json({ data: { deleted: rows.length } });
});

/** Pushes a qualified lead into the CRM leads pipeline (idempotent). */
leadQualifierRouter.post("/qualifications/:id/convert", async (req, res) => {
  const { organizationId, userId } = tenantOf(req);
  const id = idParam(req);
  const lead = await withTenant(organizationId, async (tx) => {
    const [q] = await tx
      .select()
      .from(leadQualifications)
      .where(and(eq(leadQualifications.organizationId, organizationId), eq(leadQualifications.id, id)))
      .for("update");
    if (!q) throw notFound("Qualification");
    if (q.convertedLeadId) {
      const [existing] = await tx.select().from(leads).where(eq(leads.id, q.convertedLeadId));
      if (existing) return existing;
    }
    const [created] = await tx
      .insert(leads)
      .values({
        organizationId,
        name: q.name || q.phoneNumber || "Unknown",
        email: q.email,
        phoneNumber: q.phoneNumber,
        source: "ai_lead_qualifier",
        status: "qualified",
        score: q.qualityScore != null ? q.qualityScore * 10 : null,
        notes: q.summary,
        customFields: q.details,
        followUpAt: q.appointmentAt && !Number.isNaN(Date.parse(q.appointmentAt)) ? new Date(q.appointmentAt) : null,
        createdById: userId,
      })
      .returning();
    await tx.update(leadQualifications).set({ convertedLeadId: created!.id }).where(eq(leadQualifications.id, q.id));
    return created!;
  });
  res.status(201).json({ data: lead });
});

/* ---------------------------------- Stats ---------------------------------- */

leadQualifierRouter.get("/stats", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const data = await withTenant(organizationId, async (tx) => {
    const byStatus = await tx
      .select({ status: outboundContacts.status, count: count() })
      .from(outboundContacts)
      .where(eq(outboundContacts.organizationId, organizationId))
      .groupBy(outboundContacts.status);
    const [calls] = await tx
      .select({
        totalTalkSeconds: sql<number>`coalesce(sum(${outboundContacts.durationSeconds}), 0)::float`,
        dialAttempts: sql<number>`coalesce(sum(${outboundContacts.attempts}), 0)::int`,
      })
      .from(outboundContacts)
      .where(eq(outboundContacts.organizationId, organizationId));
    const byOutcome = await tx
      .select({
        outcome: leadQualifications.outcome,
        count: count(),
        avgScore: sql<number>`round(avg(${leadQualifications.qualityScore}), 1)::float`,
      })
      .from(leadQualifications)
      .where(eq(leadQualifications.organizationId, organizationId))
      .groupBy(leadQualifications.outcome);
    const [booked] = await tx
      .select({ n: count() })
      .from(leadQualifications)
      .where(and(eq(leadQualifications.organizationId, organizationId), eq(leadQualifications.hasBookedAppointment, true)));
    return { contactsByStatus: byStatus, ...calls, qualificationsByOutcome: byOutcome, appointmentsBooked: booked?.n ?? 0 };
  });
  res.json({ data });
});

/* ------------------------------- Inbound calls ----------------------------- */

leadQualifierRouter.get("/inbound-calls", async (req, res) => {
  const { organization } = tenantOf(req);
  const q = query(req, z.object({ limit: z.coerce.number().int().min(1).max(100).default(50), cursor: z.string().optional() }));
  res.json(await listInboundCalls(organization.featureSettings.leadQualifier.inboundAgentId, q.limit, q.cursor));
});

leadQualifierRouter.get("/inbound-calls/:callId", async (req, res) => {
  const { organization } = tenantOf(req);
  const { callId } = z.object({ callId: z.string().min(1).max(200) }).parse(req.params);
  res.json({ data: await getInboundCall(organization.featureSettings.leadQualifier.inboundAgentId, callId) });
});

/* -------------------------------- Integration ------------------------------ */

/** Webhook URLs to configure in the call server and cal.com. Contains a secret: admins only. */
leadQualifierRouter.get("/integration", async (req, res) => {
  const { organizationId, role } = tenantOf(req);
  if (role === "user") throw notFound("Route");
  const base = await withSystem((tx) => getWebhookBaseUrl(tx, organizationId));
  res.json({
    data: {
      callStartedWebhookUrl: `${base}/lead-qualifier/call-started`,
      callCompletedWebhookUrl: `${base}/lead-qualifier/call-completed`,
      bookingWebhookUrl: `${base}/lead-qualifier/booking`,
    },
  });
});
