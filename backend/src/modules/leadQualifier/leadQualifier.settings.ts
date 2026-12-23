import { z } from "zod";
import type { Industry } from "../../config/industries";

/**
 * Per-organization configuration of the AI lead qualifier. Stored in
 * organizations.feature_settings.leadQualifier. Every field has a default so
 * `leadQualifierSettingsSchema.parse({})` yields a working configuration.
 */
export const qualificationCriterionSchema = z.object({
  key: z
    .string()
    .trim()
    .regex(/^[a-zA-Z][a-zA-Z0-9_]*$/, "key must be an identifier, e.g. budget or companySize"),
  description: z.string().trim().min(3).max(300),
});

export const leadQualifierSettingsSchema = z.object({
  /** Name the voice agent introduces itself with. */
  agentName: z.string().trim().min(1).max(40).default("Alex"),
  /** What the organization does. The agent's only source of facts about the business. */
  businessDescription: z.string().trim().max(4000).default(""),
  /** What a successful call achieves, in the organization's words. */
  callObjective: z
    .string()
    .trim()
    .max(1000)
    .default("Find out whether the contact is interested and a good fit, and book an appointment with our team if they are."),
  /** Policies the agent must follow on calls (things it must never promise or say). */
  rules: z.array(z.string().trim().min(3).max(300)).max(30).default([]),
  /** BCP-47 language the agent speaks, e.g. en-US, en-NG, fr-FR. */
  language: z.string().trim().min(2).max(20).default("en-US"),
  /** In-call booking through the organization's cal.com (API key stored as the calApiKey secret). */
  booking: z
    .object({
      enabled: z.boolean().default(false),
      calEventTypeId: z.number().int().positive().optional(),
    })
    .default({ enabled: false }),
  /** Outbound call server that dials leads; falls back to DEFAULT_CALL_SERVER_URL. */
  callServerUrl: z.string().url().optional(),
  outboundAgentId: z.string().trim().optional(),
  /** Retell agent that answers this organization's inbound calls. */
  inboundAgentId: z.string().trim().optional(),
  fromNumber: z.string().trim().optional(),
  /** Extra facts the analyzer extracts from each call, on top of the base fields. */
  qualificationCriteria: z.array(qualificationCriterionSchema).max(30).default([]),
  /** A lead scoring at or above this (1-10) counts as qualified. */
  minQualityScore: z.number().int().min(1).max(10).default(3),
  /** If true, only leads that booked an appointment count as qualified. */
  requireAppointment: z.boolean().default(false),
  batchSize: z.number().int().min(1).max(50).default(5),
  maxAttempts: z.number().int().min(1).max(10).default(3),
  retryDelayMinutes: z
    .number()
    .int()
    .min(1)
    .max(24 * 60)
    .default(120),
  /** Local times (organization timezone) during which calls may be placed. */
  callWindow: z
    .object({
      start: z
        .string()
        .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
        .default("09:00"),
      end: z
        .string()
        .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
        .default("20:00"),
    })
    .default({ start: "09:00", end: "20:00" }),
  smsNotifications: z
    .object({
      enabled: z.boolean().default(false),
      fromNumber: z.string().trim().optional(),
      /** Placeholders: {name} {time} {link} {organization} */
      template: z
        .string()
        .max(600)
        .default("Hi {name}, your appointment with {organization} on {time} is confirmed. Join here: {link}"),
    })
    .default({
      enabled: false,
      template: "Hi {name}, your appointment with {organization} on {time} is confirmed. Join here: {link}",
    }),
});

export type LeadQualifierSettings = z.infer<typeof leadQualifierSettingsSchema>;
export type QualificationCriterion = z.infer<typeof qualificationCriterionSchema>;

const PRESET_CRITERIA: Partial<Record<Industry, QualificationCriterion[]>> = {
  generic: [
    { key: "companyName", description: "the company the prospect works for" },
    { key: "need", description: "what the prospect needs or the problem they want solved" },
    { key: "budget", description: "the prospect's budget" },
    { key: "timeline", description: "when the prospect wants to buy or start" },
    { key: "decisionMaker", description: "true if the prospect can make the purchase decision" },
  ],
  real_estate: [
    { key: "propertyMarketType", description: "the market type the client is interested in (secondary market or off-plan)" },
    { key: "propertyDescription", description: "the property that interests the client" },
    { key: "propertyLocation", description: "the location of the property" },
    { key: "propertyPurpose", description: "investment or personal use" },
    { key: "propertySize", description: "the size of the property" },
    { key: "budget", description: "the client's budget" },
    { key: "wantsToBuy", description: "true if the client wants to buy a property" },
    { key: "wantsToSell", description: "true if the client wants to sell a property" },
    { key: "nationality", description: "the client's nationality" },
  ],
  saas: [
    { key: "companyName", description: "the prospect's company" },
    { key: "companySize", description: "number of employees at the prospect's company" },
    { key: "useCase", description: "what the prospect wants to use the product for" },
    { key: "currentTool", description: "the tool or process they use today" },
    { key: "budget", description: "the prospect's budget" },
    { key: "timeline", description: "when they plan to adopt a solution" },
    { key: "decisionMaker", description: "true if the prospect can make the purchase decision" },
  ],
  ecommerce: [
    { key: "productInterest", description: "the products the customer is interested in" },
    { key: "orderSize", description: "expected order size or quantity" },
    { key: "budget", description: "the customer's budget" },
    { key: "isWholesale", description: "true if the customer wants to buy wholesale" },
  ],
  healthcare: [
    { key: "serviceNeeded", description: "the service or treatment the patient is asking about" },
    { key: "insuranceProvider", description: "the patient's insurance provider" },
    { key: "preferredLocation", description: "the clinic location the patient prefers" },
    { key: "urgency", description: "routine, soon, or urgent" },
  ],
};

export const defaultLeadQualifierSettings = (industry: Industry): LeadQualifierSettings =>
  leadQualifierSettingsSchema.parse({
    qualificationCriteria: PRESET_CRITERIA[industry] ?? PRESET_CRITERIA.generic,
  });
