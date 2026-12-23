import { completeStructured, type ChatTurn } from "../../../integrations/llm";
import { logger } from "../../../lib/logger";
import type { MessageRole } from "../customerService.schema";
import { agentDecisionSchema, type AgentDecision } from "./agentDecision";
import { buildSystemPrompt, type PromptContext } from "./prompt";

export interface HistoryMessage {
  role: MessageRole;
  content: string;
}

/**
 * Maps the stored transcript onto chat turns: the customer is "user";
 * AI and human agent replies are "assistant" (human ones labelled so the AI
 * keeps continuity after a hand-back). System notes are skipped.
 */
const toTurns = (history: HistoryMessage[]): ChatTurn[] =>
  history.flatMap((m): ChatTurn[] => {
    if (m.role === "customer") return [{ role: "user", content: m.content }];
    if (m.role === "ai") return [{ role: "assistant", content: m.content }];
    if (m.role === "agent") return [{ role: "assistant", content: `[Human support agent]: ${m.content}` }];
    return [];
  });

export interface AgentRun {
  decision: AgentDecision;
  model: string;
  latencyMs: number;
}

/** Returns null (never throws) when the model is unavailable; the policy then hands off to a human. */
export const runAgent = async (context: PromptContext, history: HistoryMessage[]): Promise<AgentRun | null> => {
  try {
    const result = await completeStructured({
      system: buildSystemPrompt(context),
      messages: toTurns(history),
      schema: agentDecisionSchema,
      schemaName: "support_agent_decision",
      temperature: 0.2,
    });
    return { decision: result.data, model: result.model, latencyMs: result.latencyMs };
  } catch (err) {
    logger.error("Customer-service AI call failed", { err });
    return null;
  }
};
