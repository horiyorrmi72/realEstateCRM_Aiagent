import { Router, type Request } from "express";
import { z } from "zod";
import { parse } from "../../core/http";
import { isSmsConfigured, sendSms } from "../../integrations/sms";
import { notFound } from "../../lib/errors";
import { logger } from "../../lib/logger";
import type { Organization } from "../organizations/organizations.schema";
import { verifyWebhookKey } from "../organizations/organizations.service";
import { bookAppointment, checkAvailability } from "./booking.service";
import { callCompletedSchema, callStartedSchema, handleCallCompleted, handleCallStarted } from "./callResults.service";

/**
 * /api/webhooks/:organizationId/:webhookKey/lead-qualifier/...
 *
 * Machine-to-machine callbacks. The organization id + secret key in the path
 * identify and authenticate the tenant; every failure returns the same 404 so
 * the endpoint does not reveal which organizations exist.
 */
export const leadQualifierWebhooksRouter = Router({ mergeParams: true });

const resolveTenant = async (req: Request): Promise<Organization> => {
  const p = z.object({ organizationId: z.uuid(), webhookKey: z.string().min(20).max(100) }).safeParse(req.params);
  const org = p.success ? await verifyWebhookKey(p.data.organizationId, p.data.webhookKey) : null;
  if (!org || !org.enabledFeatures.includes("leadQualifier")) throw notFound("Webhook");
  return org;
};

leadQualifierWebhooksRouter.post("/call-started", async (req, res) => {
  const org = await resolveTenant(req);
  res.json({ data: await handleCallStarted(org, parse(callStartedSchema, req.body, "webhook payload")) });
});

leadQualifierWebhooksRouter.post("/call-completed", async (req, res) => {
  const org = await resolveTenant(req);
  res.json({ data: await handleCallCompleted(org, parse(callCompletedSchema, req.body, "webhook payload")) });
});

/* ------------------------- Voice-agent tools (in-call) -------------------- */
// Always 200 with { ok, ... } so the voice agent can read the result out and recover from failures.

leadQualifierWebhooksRouter.post("/tools/check-availability", async (req, res) => {
  const org = await resolveTenant(req);
  const input = parse(
    z.object({ fromDate: z.iso.date().optional(), days: z.coerce.number().int().min(1).max(14).optional() }).loose(),
    req.body?.args ?? req.body,
    "tool arguments"
  );
  res.json(await checkAvailability(org, input));
});

leadQualifierWebhooksRouter.post("/tools/book-appointment", async (req, res) => {
  const org = await resolveTenant(req);
  const input = parse(
    z
      .object({
        outboundContactId: z.uuid(),
        start: z.string().min(10).max(40),
        name: z.string().trim().min(1).max(200),
        email: z.email(),
      })
      .loose(),
    req.body?.args ?? req.body,
    "tool arguments"
  );
  res.json(await bookAppointment(org, input));
});

/** cal.com BOOKING_CREATED webhook: texts the lead a confirmation using the organization's template. */
const bookingSchema = z.object({
  triggerEvent: z.string(),
  payload: z
    .object({
      startTime: z.coerce.date(),
      status: z.string().optional(),
      smsReminderNumber: z.string().nullable().optional(),
      responses: z
        .object({
          name: z.union([z.string(), z.object({ value: z.string() }).loose()]).optional(),
          smsReminderNumber: z.union([z.string(), z.object({ value: z.string() }).loose()]).optional(),
        })
        .loose()
        .optional(),
      metadata: z.object({ videoCallUrl: z.string().optional() }).loose().optional(),
    })
    .loose(),
});

const valueOf = (v: string | { value: string } | undefined) => (typeof v === "string" ? v : v?.value);

leadQualifierWebhooksRouter.post("/booking", async (req, res) => {
  const org = await resolveTenant(req);
  const event = parse(bookingSchema, req.body, "booking payload");
  const sms = org.featureSettings.leadQualifier.smsNotifications;
  if (event.triggerEvent !== "BOOKING_CREATED" || (event.payload.status && event.payload.status !== "ACCEPTED")) {
    res.json({ data: { sent: false, reason: "ignored event" } });
    return;
  }
  const to = event.payload.smsReminderNumber ?? valueOf(event.payload.responses?.smsReminderNumber);
  const from = sms.fromNumber ?? org.featureSettings.leadQualifier.fromNumber;
  if (!sms.enabled || !to || !from || !isSmsConfigured()) {
    res.json({ data: { sent: false, reason: "SMS notifications disabled or not configured" } });
    return;
  }
  const time = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short", timeZone: org.timezone }).format(
    event.payload.startTime
  );
  const text = sms.template
    .replaceAll("{name}", valueOf(event.payload.responses?.name) ?? "there")
    .replaceAll("{time}", time)
    .replaceAll("{link}", event.payload.metadata?.videoCallUrl ?? "")
    .replaceAll("{organization}", org.name);
  try {
    const { sid } = await sendSms(from, to, text);
    res.json({ data: { sent: true, sid } });
  } catch (err) {
    logger.warn("Booking SMS failed", { err, organizationId: org.id });
    res.status(502).json({ error: { code: "sms_failed", message: "Could not send the SMS" } });
  }
});
