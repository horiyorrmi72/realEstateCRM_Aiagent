import { and, eq } from "drizzle-orm";
import { withTenant } from "../../db/tenant";
import { httpJson, HttpCallError } from "../../integrations/http";
import type { Organization } from "../organizations/organizations.schema";
import { getSecret } from "../organizations/organizations.service";
import { outboundContacts } from "./leadQualifier.schema";

/**
 * Appointment booking through the organization's own cal.com account, used
 * by the voice agent mid-call (tools check_availability / book_appointment).
 * Results are phrased for the agent to read out, and failures come back as
 * { ok: false, message } so the agent can recover instead of the call failing.
 *
 * cal.com API v2: https://cal.com/docs/api-reference/v2
 */
const CAL_BASE = "https://api.cal.com/v2";

export type ToolResult<T> = ({ ok: true } & T) | { ok: false; message: string };

const config = async (org: Organization) => {
  const s = org.featureSettings.leadQualifier.booking;
  const apiKey = await withTenant(org.id, (tx) => getSecret(tx, org.id, "calApiKey"));
  if (!s.enabled || !s.calEventTypeId || !apiKey) return null;
  return { apiKey, eventTypeId: s.calEventTypeId };
};

export const isBookingAvailable = async (org: Organization) => Boolean(await config(org));

const formatForSpeech = (iso: string, timeZone: string) =>
  new Intl.DateTimeFormat("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone,
  }).format(new Date(iso));

export const checkAvailability = async (
  org: Organization,
  input: { fromDate?: string; days?: number }
): Promise<ToolResult<{ slots: { start: string; spoken: string }[] }>> => {
  const cfg = await config(org);
  if (!cfg) return { ok: false, message: "Booking is not available. Offer to have the team call back to arrange a time." };
  const start = input.fromDate ? new Date(`${input.fromDate}T00:00:00Z`) : new Date();
  const end = new Date(start.getTime() + (input.days ?? 5) * 86_400_000);
  try {
    const res = await httpJson<{ data: Record<string, { start: string }[]> }>(
      `${CAL_BASE}/slots?eventTypeId=${cfg.eventTypeId}&start=${start.toISOString()}&end=${end.toISOString()}&timeZone=${encodeURIComponent(org.timezone)}`,
      { method: "GET", headers: { Authorization: `Bearer ${cfg.apiKey}`, "cal-api-version": "2024-09-04" } }
    );
    const slots = Object.values(res.data)
      .flat()
      .filter((s) => new Date(s.start) > new Date())
      .slice(0, 12)
      .map((s) => ({ start: s.start, spoken: formatForSpeech(s.start, org.timezone) }));
    if (!slots.length) return { ok: false, message: "No open times in that range. Try later dates." };
    return { ok: true, slots };
  } catch {
    return { ok: false, message: "The calendar could not be reached. Offer to have the team call back to arrange a time." };
  }
};

export const bookAppointment = async (
  org: Organization,
  input: { outboundContactId: string; start: string; name: string; email: string }
): Promise<ToolResult<{ start: string; spoken: string }>> => {
  const cfg = await config(org);
  if (!cfg) return { ok: false, message: "Booking is not available. Offer to have the team call back to arrange a time." };
  const startDate = new Date(input.start);
  if (Number.isNaN(startDate.getTime()) || startDate <= new Date()) {
    return { ok: false, message: "That time is not valid. Use a start time returned by check_availability." };
  }
  // The contact must belong to this organization.
  const [contact] = await withTenant(org.id, (tx) =>
    tx
      .select({ id: outboundContacts.id, phoneNumber: outboundContacts.phoneNumber })
      .from(outboundContacts)
      .where(and(eq(outboundContacts.organizationId, org.id), eq(outboundContacts.id, input.outboundContactId)))
  );
  if (!contact) return { ok: false, message: "Unknown contact." };

  try {
    const res = await httpJson<{ data: { uid?: string; id?: number; start?: string } }>(`${CAL_BASE}/bookings`, {
      headers: { Authorization: `Bearer ${cfg.apiKey}`, "cal-api-version": "2024-08-13" },
      json: {
        start: startDate.toISOString(),
        eventTypeId: cfg.eventTypeId,
        attendee: { name: input.name, email: input.email, timeZone: org.timezone, phoneNumber: contact.phoneNumber },
        metadata: { outboundContactId: contact.id, source: "ai_lead_qualifier" },
      },
    });
    const bookedStart = res.data.start ?? startDate.toISOString();
    await withTenant(org.id, (tx) =>
      tx
        .update(outboundContacts)
        .set({ appointmentAt: new Date(bookedStart), bookingReference: String(res.data.uid ?? res.data.id ?? "") })
        .where(and(eq(outboundContacts.organizationId, org.id), eq(outboundContacts.id, contact.id)))
    );
    return { ok: true, start: bookedStart, spoken: formatForSpeech(bookedStart, org.timezone) };
  } catch (err) {
    const taken = err instanceof HttpCallError && (err.status === 400 || err.status === 409);
    return {
      ok: false,
      message: taken
        ? "That time is no longer available. Offer another time from check_availability."
        : "Booking failed. Offer to have the team confirm a time by email.",
    };
  }
};
