import { z } from "zod";
import type { Industry } from "../../config/industries";

/**
 * Per-organization configuration of the AI customer-service agent. Stored in
 * organizations.feature_settings.customerService.
 */
export const ESCALATION_CHANNELS = ["human_queue", "email", "webhook"] as const;
export type EscalationChannel = (typeof ESCALATION_CHANNELS)[number];

export const departmentSchema = z
  .object({
    key: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9_-]{2,40}$/),
    name: z.string().trim().min(2).max(80),
    /** Shown to the AI so it knows when to route a conversation here. */
    description: z.string().trim().max(500).default(""),
    /**
     * human_queue: assign to an available team member in this department
     * email:       send the hand-off to `target` (an email address)
     * webhook:     POST the hand-off JSON to `target` (e.g. a Slack incoming webhook)
     */
    channel: z.enum(ESCALATION_CHANNELS).default("human_queue"),
    target: z.string().trim().optional(),
  })
  .superRefine((d, ctx) => {
    if (d.channel === "email" && !z.email().safeParse(d.target).success) {
      ctx.addIssue({ code: "custom", path: ["target"], message: "email channel needs a valid email target" });
    }
    if (d.channel === "webhook" && !z.url().safeParse(d.target).success) {
      ctx.addIssue({ code: "custom", path: ["target"], message: "webhook channel needs a valid URL target" });
    }
  });

export type Department = z.infer<typeof departmentSchema>;

export const customerServiceSettingsSchema = z
  .object({
    assistantName: z.string().trim().min(1).max(40).default("Ava"),
    businessDescription: z.string().trim().max(4000).default(""),
    tone: z.string().trim().max(200).default("friendly, concise and professional"),
    greeting: z.string().trim().max(300).default("Hi! How can I help you today?"),
    /** Policies the AI must follow (things it must never promise or say). */
    rules: z.array(z.string().trim().min(3).max(300)).max(30).default([]),
    widget: z
      .object({
        primaryColor: z
          .string()
          .regex(/^#[0-9a-fA-F]{6}$/)
          .default("#2563eb"),
        /** Origins allowed to embed the chat widget. Empty = any origin. */
        allowedOrigins: z.array(z.url()).max(20).default([]),
      })
      .default({ primaryColor: "#2563eb", allowedOrigins: [] }),
    departments: z.array(departmentSchema).min(1).max(20),
    fallbackDepartment: z.string().default("general"),
    escalation: z
      .object({
        /** Customer phrases that always trigger a hand-off to a human. */
        keywords: z
          .array(z.string().trim().toLowerCase().min(2))
          .default(["human", "real person", "agent", "manager", "complaint", "lawyer"]),
        /** Hand off after this many AI replies in one conversation. */
        maxAiTurns: z.number().int().min(1).max(100).default(15),
        /** Hand off when the AI's self-reported confidence falls below this. */
        minConfidence: z.number().min(0).max(1).default(0.4),
        /** Hand off after this many consecutive negative-sentiment customer messages. */
        negativeSentimentStreak: z.number().int().min(1).max(10).default(2),
      })
      .default({
        keywords: ["human", "real person", "agent", "manager", "complaint", "lawyer"],
        maxAiTurns: 15,
        minConfidence: 0.4,
        negativeSentimentStreak: 2,
      }),
    /** Number of past messages sent to the model as context. */
    historyWindow: z.number().int().min(4).max(60).default(20),
  })
  .superRefine((s, ctx) => {
    const keys = s.departments.map((d) => d.key);
    if (new Set(keys).size !== keys.length) {
      ctx.addIssue({ code: "custom", path: ["departments"], message: "department keys must be unique" });
    }
    if (!keys.includes(s.fallbackDepartment)) {
      ctx.addIssue({
        code: "custom",
        path: ["fallbackDepartment"],
        message: "fallbackDepartment must be one of the department keys",
      });
    }
  });

export type CustomerServiceSettings = z.infer<typeof customerServiceSettingsSchema>;

const BASE_DEPARTMENTS: Department[] = [
  {
    key: "general",
    name: "General support",
    description: "Anything that fits no other department, or when unsure",
    channel: "human_queue",
  },
  {
    key: "billing",
    name: "Billing & payments",
    description: "Refunds, charges, invoices, failed payments, subscription changes",
    channel: "human_queue",
  },
  {
    key: "technical",
    name: "Technical support",
    description: "Bugs, outages, error messages, login and account access problems",
    channel: "human_queue",
  },
];

const PRESET_DEPARTMENTS: Partial<Record<Industry, Department[]>> = {
  real_estate: [
    ...BASE_DEPARTMENTS,
    {
      key: "sales",
      name: "Sales agents",
      description: "Viewings, offers, availability and pricing negotiations",
      channel: "human_queue",
    },
  ],
  saas: [
    ...BASE_DEPARTMENTS,
    { key: "sales", name: "Sales", description: "Pricing, demos, enterprise plans, upgrades", channel: "human_queue" },
  ],
  ecommerce: [
    ...BASE_DEPARTMENTS,
    {
      key: "orders",
      name: "Orders & delivery",
      description: "Order status, shipping, delivery problems, returns and exchanges",
      channel: "human_queue",
    },
  ],
  healthcare: [
    ...BASE_DEPARTMENTS,
    {
      key: "clinical",
      name: "Clinical team",
      description:
        "Symptoms, medication, anything needing a clinician. Emergencies: tell the customer to call emergency services now.",
      channel: "human_queue",
    },
    {
      key: "appointments",
      name: "Appointments",
      description: "Booking, rescheduling and cancelling appointments",
      channel: "human_queue",
    },
  ],
};

const PRESET_RULES: Partial<Record<Industry, string[]>> = {
  healthcare: [
    "Never diagnose or give medical advice; route clinical questions to the clinical team.",
    "If the customer describes an emergency, tell them to contact emergency services immediately and escalate as urgent.",
  ],
};

export const defaultCustomerServiceSettings = (industry: Industry): CustomerServiceSettings =>
  customerServiceSettingsSchema.parse({
    departments: PRESET_DEPARTMENTS[industry] ?? BASE_DEPARTMENTS,
    rules: PRESET_RULES[industry] ?? [],
  });
