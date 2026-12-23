import { index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { deletedAt, primaryId, timestamps } from "../../../db/columns";
import { organizationId, tenantPolicies } from "../../../db/tenantColumns";
import { users } from "../../identity/identity.schema";
import { contacts } from "../contacts/contacts.schema";
import { leads } from "../leads/leads.schema";

/**
 * Activity records attached to a contact and/or a lead: tasks, meetings,
 * logged emails, text messages and phone calls.
 */
const tz = () => timestamp({ withTimezone: true, mode: "date" });
const contactRef = () => uuid().references(() => contacts.id, { onDelete: "cascade" });
const leadRef = () => uuid().references(() => leads.id, { onDelete: "cascade" });
const userRef = () => uuid().references(() => users.id, { onDelete: "set null" });

export const tasks = pgTable(
  "tasks",
  {
    id: primaryId(),
    organizationId: organizationId(),
    title: text().notNull(),
    category: text(),
    description: text(),
    notes: text(),
    status: text().notNull().default("open"),
    url: text(),
    startAt: tz(),
    endAt: tz(),
    reminderAt: tz(),
    contactId: contactRef(),
    leadId: leadRef(),
    assignedToId: userRef(),
    createdById: userRef(),
    deletedAt: deletedAt(),
    ...timestamps(),
  },
  (t) => [index().on(t.organizationId, t.startAt), index().on(t.contactId), index().on(t.leadId), ...tenantPolicies()]
);

export const meetings = pgTable(
  "meetings",
  {
    id: primaryId(),
    organizationId: organizationId(),
    agenda: text().notNull(),
    location: text(),
    related: text(),
    scheduledAt: tz(),
    notes: text(),
    createdById: userRef(),
    deletedAt: deletedAt(),
    ...timestamps(),
  },
  (t) => [index().on(t.organizationId, t.scheduledAt), ...tenantPolicies()]
);

export const meetingAttendees = pgTable(
  "meeting_attendees",
  {
    id: primaryId(),
    organizationId: organizationId(),
    meetingId: uuid()
      .notNull()
      .references(() => meetings.id, { onDelete: "cascade" }),
    contactId: contactRef(),
    leadId: leadRef(),
  },
  (t) => [index().on(t.meetingId), index().on(t.contactId), index().on(t.leadId), ...tenantPolicies()]
);

export const emailLogs = pgTable(
  "email_logs",
  {
    id: primaryId(),
    organizationId: organizationId(),
    senderId: userRef(),
    recipient: text().notNull(),
    category: text(),
    subject: text(),
    message: text(),
    contactId: contactRef(),
    leadId: leadRef(),
    sentAt: tz().notNull().defaultNow(),
    ...timestamps(),
  },
  (t) => [index().on(t.organizationId, t.sentAt), index().on(t.contactId), index().on(t.leadId), ...tenantPolicies()]
);

export const textMessages = pgTable(
  "text_messages",
  {
    id: primaryId(),
    organizationId: organizationId(),
    senderId: userRef(),
    to: text().notNull(),
    message: text().notNull(),
    contactId: contactRef(),
    leadId: leadRef(),
    sentAt: tz().notNull().defaultNow(),
    ...timestamps(),
  },
  (t) => [index().on(t.organizationId, t.sentAt), index().on(t.contactId), index().on(t.leadId), ...tenantPolicies()]
);

export const callLogs = pgTable(
  "call_logs",
  {
    id: primaryId(),
    organizationId: organizationId(),
    senderId: userRef(),
    recipient: text(),
    phoneNumber: text(),
    category: text(),
    durationSeconds: integer(),
    notes: text(),
    startedAt: tz(),
    endedAt: tz(),
    contactId: contactRef(),
    leadId: leadRef(),
    ...timestamps(),
  },
  (t) => [index().on(t.organizationId, t.createdAt), index().on(t.contactId), index().on(t.leadId), ...tenantPolicies()]
);
