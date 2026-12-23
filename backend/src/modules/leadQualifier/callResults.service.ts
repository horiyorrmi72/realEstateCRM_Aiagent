import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { withTenant } from "../../db/tenant";
import { logger } from "../../lib/logger";
import type { Organization } from "../organizations/organizations.schema";
import { scheduleRetryOrGiveUp } from "./callScheduler";
import { analyzeCall, isQualified } from "./leadAnalyzer";
import { leadQualifications, outboundContacts } from "./leadQualifier.schema";
import { parseTranscript, transcriptToText } from "./transcript";

/**
 * Webhook payloads from the call server. Field names follow the existing
 * call server (snake_case); unknown fields are ignored.
 */
const metadataSchema = z.object({ outboundContactId: z.uuid().optional() }).loose().optional();

export const callStartedSchema = z.object({
  call_id: z.string().min(1).max(200),
  phoneNumber: z.string().max(40).optional(),
  metadata: metadataSchema,
});

export const callCompletedSchema = z.object({
  call_id: z.string().min(1).max(200),
  to: z.string().max(40).optional(),
  status: z.string().max(60),
  call_length: z.coerce.number().nonnegative().optional(), // minutes
  summary: z.string().max(20_000).nullable().optional(),
  started_at: z.coerce.date().nullable().optional(),
  end_at: z.coerce.date().nullable().optional(),
  concatenated_transcript: z.string().max(200_000).nullable().optional(),
  recording_url: z.string().max(2000).nullable().optional(),
  metadata: metadataSchema,
});

const UNANSWERED = new Set(["no-answer", "no_answer", "busy", "failed", "voicemail", "canceled", "cancelled", "not_connected"]);

/** Finds the contact a webhook refers to: by metadata id, else by call id, else by phone number. */
const findContact = async (orgId: string, ref: { id?: string; callId?: string; phone?: string }) =>
  withTenant(orgId, async (tx) => {
    const by = ref.id
      ? eq(outboundContacts.id, ref.id)
      : ref.callId
        ? eq(outboundContacts.callId, ref.callId)
        : ref.phone
          ? eq(outboundContacts.phoneNumber, ref.phone)
          : undefined;
    if (!by) return undefined;
    const [c] = await tx
      .select()
      .from(outboundContacts)
      .where(and(eq(outboundContacts.organizationId, orgId), by))
      .limit(1);
    return c;
  });

export const handleCallStarted = async (org: Organization, payload: z.infer<typeof callStartedSchema>) => {
  const contact = await findContact(org.id, { id: payload.metadata?.outboundContactId, phone: payload.phoneNumber });
  if (!contact) return { matched: false };
  await withTenant(org.id, (tx) =>
    tx
      .update(outboundContacts)
      .set({ callId: payload.call_id })
      .where(and(eq(outboundContacts.organizationId, org.id), eq(outboundContacts.id, contact.id)))
  );
  return { matched: true };
};

/**
 * Records the call result, then (for answered calls) runs the AI analysis and
 * stores the qualification. Idempotent: a repeated delivery of the same
 * completed call does not create a second qualification.
 */
export const handleCallCompleted = async (org: Organization, payload: z.infer<typeof callCompletedSchema>) => {
  const contact = await findContact(org.id, {
    id: payload.metadata?.outboundContactId,
    callId: payload.call_id,
    phone: payload.to,
  });
  if (!contact) return { matched: false };
  const settings = org.featureSettings.leadQualifier;
  const status = payload.status.toLowerCase();

  if (UNANSWERED.has(status)) {
    await withTenant(org.id, (tx) =>
      tx
        .update(outboundContacts)
        .set({ callId: payload.call_id, providerStatus: status })
        .where(and(eq(outboundContacts.organizationId, org.id), eq(outboundContacts.id, contact.id)))
    );
    await scheduleRetryOrGiveUp(org.id, contact.id, contact.attempts, settings, `Call ended: ${status}`);
    return { matched: true, outcome: "retry" as const };
  }

  const transcript = parseTranscript(payload.concatenated_transcript);
  const firstCompletion = await withTenant(org.id, async (tx) => {
    const [updated] = await tx
      .update(outboundContacts)
      .set({
        status: "completed",
        callId: payload.call_id,
        providerStatus: status,
        durationSeconds: payload.call_length != null ? Math.round(payload.call_length * 60 * 100) / 100 : null,
        summary: payload.summary ?? null,
        transcript,
        recordingUrl: payload.recording_url ?? null,
        startedAt: payload.started_at ?? null,
        endedAt: payload.end_at ?? null,
        lastError: null,
      })
      .where(and(eq(outboundContacts.organizationId, org.id), eq(outboundContacts.id, contact.id)))
      .returning({ id: outboundContacts.id });
    const [existing] = await tx
      .select({ id: leadQualifications.id })
      .from(leadQualifications)
      .where(and(eq(leadQualifications.organizationId, org.id), eq(leadQualifications.outboundContactId, contact.id)));
    return Boolean(updated) && !existing;
  });
  if (!firstCompletion) return { matched: true, outcome: "duplicate" as const };

  // Slow: runs outside any transaction.
  let analysis;
  try {
    analysis = await analyzeCall({
      organizationName: org.name,
      industry: org.industry,
      settings,
      summary: payload.summary ?? null,
      transcript: transcriptToText(transcript),
    });
  } catch (err) {
    logger.error("Lead analysis failed", { err, organizationId: org.id, contactId: contact.id });
    // The call data is stored; analysis can be re-run via POST /lead-qualifier/contacts/:id/reanalyze.
    return { matched: true, outcome: "analysis_failed" as const };
  }

  // A booking made through our tools is a fact; it overrides what the analyzer inferred from the transcript.
  const [fresh] = await withTenant(org.id, (tx) =>
    tx
      .select({ appointmentAt: outboundContacts.appointmentAt })
      .from(outboundContacts)
      .where(and(eq(outboundContacts.organizationId, org.id), eq(outboundContacts.id, contact.id)))
  );
  if (fresh?.appointmentAt) {
    analysis.hasBookedAppointment = true;
    analysis.appointmentAt = fresh.appointmentAt.toISOString();
  }
  const outcome = isQualified(analysis, settings) ? "qualified" : "unqualified";
  await withTenant(org.id, (tx) =>
    tx
      .insert(leadQualifications)
      .values({
        organizationId: org.id,
        outboundContactId: contact.id,
        outcome,
        name: analysis.name ?? contact.name,
        email: analysis.email ?? contact.email,
        phoneNumber: contact.phoneNumber,
        qualityScore: analysis.qualityScore,
        hasBookedAppointment: analysis.hasBookedAppointment,
        appointmentAt: analysis.appointmentAt,
        callBackRequested: analysis.callBackRequested,
        details: analysis.details,
        summary: analysis.summary,
      })
      .onConflictDoNothing({ target: leadQualifications.outboundContactId })
  );
  return { matched: true, outcome };
};

/** Re-runs analysis for a completed call (after an AI outage or a criteria change). */
export const reanalyze = async (org: Pick<Organization, "id" | "name" | "industry" | "featureSettings">, contactId: string) => {
  const contact = await findContact(org.id, { id: contactId });
  if (!contact || contact.status !== "completed") return null;
  const settings = org.featureSettings.leadQualifier;
  const analysis = await analyzeCall({
    organizationName: org.name,
    industry: org.industry,
    settings,
    summary: contact.summary,
    transcript: transcriptToText(contact.transcript ?? []),
  });
  if (contact.appointmentAt) {
    analysis.hasBookedAppointment = true;
    analysis.appointmentAt = contact.appointmentAt.toISOString();
  }
  const values = {
    outcome: isQualified(analysis, settings) ? ("qualified" as const) : ("unqualified" as const),
    name: analysis.name ?? contact.name,
    email: analysis.email ?? contact.email,
    phoneNumber: contact.phoneNumber,
    qualityScore: analysis.qualityScore,
    hasBookedAppointment: analysis.hasBookedAppointment,
    appointmentAt: analysis.appointmentAt,
    callBackRequested: analysis.callBackRequested,
    details: analysis.details,
    summary: analysis.summary,
  };
  const [row] = await withTenant(org.id, (tx) =>
    tx
      .insert(leadQualifications)
      .values({ organizationId: org.id, outboundContactId: contact.id, ...values })
      .onConflictDoUpdate({ target: leadQualifications.outboundContactId, set: values })
      .returning()
  );
  return row;
};
