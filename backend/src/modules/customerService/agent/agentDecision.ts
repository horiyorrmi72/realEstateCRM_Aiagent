import { z } from "zod";

/** Structured output the AI agent must return for every customer message. */
export const agentDecisionSchema = z.object({
  reply: z.string().min(1).max(4000).describe("The message to send to the customer"),
  intent: z.string().max(80).describe("Short snake_case label of what the customer wants, e.g. refund_request"),
  sentiment: z.enum(["positive", "neutral", "negative"]).describe("The customer's sentiment in their latest message"),
  confidence: z.number().min(0).max(1).describe("How confident you are that the reply fully and correctly answers the customer"),
  answerSource: z
    .enum(["knowledge_base", "business_profile", "conversation", "out_of_scope", "none"])
    .describe(
      "Where the reply's facts come from: knowledge_base (cite usedArticleIds), business_profile, conversation (greetings, clarifying questions, repeating what the customer said), out_of_scope (politely declining an unrelated request), none (you lack the information)"
    ),
  resolved: z.boolean().describe("True if the customer's issue appears fully resolved"),
  escalate: z.boolean().describe("True if a human must take over"),
  department: z.string().nullable().describe("Department key to escalate to, or null"),
  priority: z.enum(["low", "normal", "high", "urgent"]),
  escalationReason: z.string().max(500).nullable(),
  handoffSummary: z
    .string()
    .max(1500)
    .nullable()
    .describe("When escalating: a brief for the human agent with the issue, facts gathered and what was already tried"),
  usedArticleIds: z.array(z.string()).max(10).default([]),
});

export type AgentDecision = z.infer<typeof agentDecisionSchema>;
