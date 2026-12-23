import { and, desc, eq, inArray, isNull, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { Router } from "express";
import { z } from "zod";
import { tenantOf } from "../../../core/auth/context";
import { assertReferencesInTenant, crudRouter } from "../../../core/crud";
import { body, idParam } from "../../../core/http";
import { withTenant } from "../../../db/tenant";
import { badRequest, notFound } from "../../../lib/errors";
import { documents } from "../documents/documents.schema";
import { assigneeRef, contactRef, leadRef, optionalDate, optionalText, optionalUuid } from "../shared";
import { callLogs, emailLogs, meetingAttendees, meetings, tasks, textMessages } from "./activities.schema";

/* ----------------------------------- Tasks --------------------------------- */

export const tasksApi = crudRouter({
  table: tasks,
  entity: "Task",
  createSchema: z.object({
    title: z.string().trim().min(1).max(300),
    category: optionalText(100),
    description: optionalText(5000),
    notes: optionalText(5000),
    status: z.enum(["open", "in_progress", "done", "cancelled"]).default("open"),
    url: z.url().nullable().optional(),
    startAt: optionalDate,
    endAt: optionalDate,
    reminderAt: optionalDate,
    contactId: optionalUuid,
    leadId: optionalUuid,
    assignedToId: optionalUuid,
  }),
  searchColumns: [tasks.title, tasks.description],
  filters: { status: tasks.status, contactId: tasks.contactId, leadId: tasks.leadId, assignedToId: tasks.assignedToId },
  orderBy: { column: tasks.startAt, direction: "desc" },
  references: [contactRef, leadRef, assigneeRef],
});

/* ---------------------------- Logged communications ------------------------ */

export const emailLogsApi = crudRouter({
  table: emailLogs,
  actorField: "senderId",
  entity: "Email",
  createSchema: z.object({
    recipient: z.string().trim().min(1).max(320),
    category: optionalText(100),
    subject: optionalText(500),
    message: optionalText(20000),
    contactId: optionalUuid,
    leadId: optionalUuid,
    sentAt: z.coerce.date().optional(),
  }),
  searchColumns: [emailLogs.recipient, emailLogs.subject],
  filters: { contactId: emailLogs.contactId, leadId: emailLogs.leadId, senderId: emailLogs.senderId },
  orderBy: { column: emailLogs.sentAt, direction: "desc" },
  references: [contactRef, leadRef],
});

export const textMessagesApi = crudRouter({
  table: textMessages,
  actorField: "senderId",
  entity: "Text message",
  createSchema: z.object({
    to: z.string().trim().min(3).max(30),
    message: z.string().trim().min(1).max(1600),
    contactId: optionalUuid,
    leadId: optionalUuid,
    sentAt: z.coerce.date().optional(),
  }),
  searchColumns: [textMessages.to, textMessages.message],
  filters: { contactId: textMessages.contactId, leadId: textMessages.leadId, senderId: textMessages.senderId },
  orderBy: { column: textMessages.sentAt, direction: "desc" },
  references: [contactRef, leadRef],
});

export const callLogsApi = crudRouter({
  table: callLogs,
  actorField: "senderId",
  entity: "Call",
  createSchema: z.object({
    recipient: optionalText(200),
    phoneNumber: optionalText(30),
    category: optionalText(100),
    durationSeconds: z.number().int().min(0).nullable().optional(),
    notes: optionalText(10000),
    startedAt: optionalDate,
    endedAt: optionalDate,
    contactId: optionalUuid,
    leadId: optionalUuid,
  }),
  searchColumns: [callLogs.recipient, callLogs.phoneNumber, callLogs.notes],
  filters: { contactId: callLogs.contactId, leadId: callLogs.leadId, senderId: callLogs.senderId },
  references: [contactRef, leadRef],
});

/* ---------------------------------- Meetings ------------------------------- */

const meetingSchema = z.object({
  agenda: z.string().trim().min(1).max(500),
  location: optionalText(300),
  related: optionalText(100),
  scheduledAt: optionalDate,
  notes: optionalText(10000),
  contactIds: z.array(z.uuid()).max(100).default([]),
  leadIds: z.array(z.uuid()).max(100).default([]),
});

export const meetingsRouter = Router();

const meetingWithAttendees = async (orgId: string, meetingId: string) =>
  withTenant(orgId, async (tx) => {
    const [meeting] = await tx
      .select()
      .from(meetings)
      .where(and(eq(meetings.organizationId, orgId), eq(meetings.id, meetingId), isNull(meetings.deletedAt)));
    if (!meeting) throw notFound("Meeting");
    const attendees = await tx
      .select({ contactId: meetingAttendees.contactId, leadId: meetingAttendees.leadId })
      .from(meetingAttendees)
      .where(and(eq(meetingAttendees.organizationId, orgId), eq(meetingAttendees.meetingId, meetingId)));
    return {
      ...meeting,
      contactIds: attendees.flatMap((a) => (a.contactId ? [a.contactId] : [])),
      leadIds: attendees.flatMap((a) => (a.leadId ? [a.leadId] : [])),
    };
  });

meetingsRouter.get("/", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const rows = await withTenant(organizationId, (tx) =>
    tx
      .select()
      .from(meetings)
      .where(and(eq(meetings.organizationId, organizationId), isNull(meetings.deletedAt)))
      .orderBy(desc(meetings.scheduledAt))
      .limit(500)
  );
  res.json({ data: rows });
});

meetingsRouter.get("/:id", async (req, res) => {
  const { organizationId } = tenantOf(req);
  res.json({ data: await meetingWithAttendees(organizationId, idParam(req)) });
});

meetingsRouter.post("/", async (req, res) => {
  const { organizationId, userId } = tenantOf(req);
  const { contactIds, leadIds, ...input } = body(req, meetingSchema.strict());
  const id = await withTenant(organizationId, async (tx) => {
    await assertReferencesInTenant(tx, organizationId, { contactId: contactIds, leadId: leadIds }, [contactRef, leadRef]);
    const [meeting] = await tx
      .insert(meetings)
      .values({ ...input, organizationId, createdById: userId })
      .returning({ id: meetings.id });
    const attendees = [
      ...contactIds.map((contactId) => ({ organizationId, meetingId: meeting!.id, contactId })),
      ...leadIds.map((leadId) => ({ organizationId, meetingId: meeting!.id, leadId })),
    ];
    if (attendees.length) await tx.insert(meetingAttendees).values(attendees);
    return meeting!.id;
  });
  res.status(201).json({ data: await meetingWithAttendees(organizationId, id) });
});

meetingsRouter.delete("/:id", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const rows = await withTenant(organizationId, (tx) =>
    tx
      .update(meetings)
      .set({ deletedAt: new Date() })
      .where(and(eq(meetings.organizationId, organizationId), eq(meetings.id, idParam(req)), isNull(meetings.deletedAt)))
      .returning({ id: meetings.id })
  );
  if (!rows.length) throw notFound("Meeting");
  res.status(204).end();
});

/* ---------------------------------- Timeline ------------------------------- */

/**
 * Everything that happened with one contact or lead: the CRM "view" page.
 * Exactly one of contactId / leadId must be given.
 */
export const getTimeline = (orgId: string, subject: { contactId?: string; leadId?: string }) => {
  if (Boolean(subject.contactId) === Boolean(subject.leadId)) throw badRequest("Give exactly one of contactId or leadId");
  return withTenant(orgId, async (tx) => {
    const by = (cols: { contactId: AnyPgColumn; leadId: AnyPgColumn }): SQL =>
      subject.contactId ? eq(cols.contactId, subject.contactId) : eq(cols.leadId, subject.leadId!);

    const meetingIds = tx
      .select({ id: meetingAttendees.meetingId })
      .from(meetingAttendees)
      .where(and(eq(meetingAttendees.organizationId, orgId), by(meetingAttendees)));

    const [emailRows, textRows, callRows, taskRows, meetingRows, documentRows] = await Promise.all([
      tx
        .select()
        .from(emailLogs)
        .where(and(eq(emailLogs.organizationId, orgId), by(emailLogs)))
        .orderBy(desc(emailLogs.sentAt)),
      tx
        .select()
        .from(textMessages)
        .where(and(eq(textMessages.organizationId, orgId), by(textMessages)))
        .orderBy(desc(textMessages.sentAt)),
      tx
        .select()
        .from(callLogs)
        .where(and(eq(callLogs.organizationId, orgId), by(callLogs)))
        .orderBy(desc(callLogs.createdAt)),
      tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.organizationId, orgId), isNull(tasks.deletedAt), by(tasks)))
        .orderBy(desc(tasks.startAt)),
      tx
        .select()
        .from(meetings)
        .where(and(eq(meetings.organizationId, orgId), isNull(meetings.deletedAt), inArray(meetings.id, meetingIds)))
        .orderBy(desc(meetings.scheduledAt)),
      tx
        .select({
          id: documents.id,
          fileName: documents.fileName,
          mimeType: documents.mimeType,
          sizeBytes: documents.sizeBytes,
          createdAt: documents.createdAt,
        })
        .from(documents)
        .where(and(eq(documents.organizationId, orgId), isNull(documents.deletedAt), by(documents))),
    ]);
    return {
      emails: emailRows,
      textMessages: textRows,
      calls: callRows,
      tasks: taskRows,
      meetings: meetingRows,
      documents: documentRows,
    };
  });
};
