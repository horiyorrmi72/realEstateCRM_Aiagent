import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { primaryId, timestamps } from "../../db/columns";
import { organizationId, tenantPolicies } from "../../db/tenantColumns";
import { users } from "../identity/identity.schema";
import { leads } from "../crm/leads/leads.schema";

const tz = () => timestamp({ withTimezone: true, mode: "date" });

/**
 * Lifecycle of a contact in the outbound dialing queue:
 *   pending -> dialing -> completed
 *                      -> retry_scheduled -> dialing ... -> no_answer (attempts exhausted)
 *                      -> failed (call server rejected the request permanently)
 */
export const outboundContactStatus = pgEnum("outbound_contact_status", [
  "pending",
  "dialing",
  "retry_scheduled",
  "completed",
  "no_answer",
  "failed",
]);
export type OutboundContactStatus = (typeof outboundContactStatus.enumValues)[number];

export interface TranscriptTurn {
  speaker: string;
  message: string;
}

export const outboundContacts = pgTable(
  "outbound_contacts",
  {
    id: primaryId(),
    organizationId: organizationId(),
    name: text().notNull().default(""),
    email: text(),
    phoneNumber: text().notNull(),
    status: outboundContactStatus().notNull().default("pending"),
    attempts: integer().notNull().default(0),
    nextAttemptAt: tz().notNull().defaultNow(),
    lastAttemptAt: tz(),
    lastError: text(),
    callId: text(),
    providerStatus: text(),
    durationSeconds: numeric({ precision: 10, scale: 2, mode: "number" }),
    summary: text(),
    transcript: jsonb().$type<TranscriptTurn[]>(),
    recordingUrl: text(),
    startedAt: tz(),
    endedAt: tz(),
    /** Set when the AI booked an appointment during the call. */
    appointmentAt: tz(),
    bookingReference: text(),
    createdById: uuid().references(() => users.id, { onDelete: "set null" }),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex().on(t.organizationId, t.phoneNumber),
    uniqueIndex("outbound_contacts_org_email_unique")
      .on(t.organizationId, sql`lower(${t.email})`)
      .where(sql`${t.email} is not null`),
    index().on(t.organizationId, t.callId),
    // Scheduler scan: due contacts across all organizations.
    index("outbound_contacts_due_idx")
      .on(t.nextAttemptAt)
      .where(sql`${t.status} in ('pending', 'retry_scheduled')`),
    ...tenantPolicies(),
  ]
);

export const qualificationOutcome = pgEnum("qualification_outcome", ["qualified", "unqualified"]);

/** The AI's assessment of one completed call. */
export const leadQualifications = pgTable(
  "lead_qualifications",
  {
    id: primaryId(),
    organizationId: organizationId(),
    outboundContactId: uuid()
      .notNull()
      .references(() => outboundContacts.id, { onDelete: "cascade" }),
    outcome: qualificationOutcome().notNull(),
    name: text(),
    email: text(),
    phoneNumber: text(),
    qualityScore: integer(),
    hasBookedAppointment: boolean().notNull().default(false),
    appointmentAt: text(),
    callBackRequested: boolean().notNull().default(false),
    /** Answers to the organization's qualification criteria. */
    details: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    summary: text(),
    /** Set when a qualified lead is pushed into the CRM leads table. */
    convertedLeadId: uuid().references(() => leads.id, { onDelete: "set null" }),
    ...timestamps(),
  },
  (t) => [uniqueIndex().on(t.outboundContactId), index().on(t.organizationId, t.outcome, t.createdAt), ...tenantPolicies()]
);

export type OutboundContact = typeof outboundContacts.$inferSelect;
export type LeadQualification = typeof leadQualifications.$inferSelect;
