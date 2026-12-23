import type { CustomerServiceSettings } from "../customerService.settings";
import type { ConversationPriority, EscalationTrigger, Sentiment } from "../customerService.schema";
import type { AgentDecision } from "./agentDecision";

/**
 * Decides whether a conversation goes to a human, combining the AI's own
 * judgement with the organization's guardrails. Pure function: no I/O, fully
 * unit-tested. The AI cannot talk its way out of a configured rule: rules are
 * evaluated independently of what the model says.
 */
export interface PolicyInput {
  /** null when the AI call failed. */
  decision: AgentDecision | null;
  customerMessage: string;
  aiTurnsSoFar: number;
  negativeStreakSoFar: number;
  settings: CustomerServiceSettings;
  /** Ids of the knowledge-base articles that were actually given to the model this turn. */
  providedArticleIds: string[];
}

export interface PolicyOutcome {
  escalate: boolean;
  trigger?: EscalationTrigger;
  reason?: string;
  department: string;
  priority: ConversationPriority;
  sentiment: Sentiment | null;
  negativeStreak: number;
}

const PRIORITY_ORDER: ConversationPriority[] = ["low", "normal", "high", "urgent"];
const atLeast = (p: ConversationPriority, floor: ConversationPriority) =>
  PRIORITY_ORDER.indexOf(p) >= PRIORITY_ORDER.indexOf(floor) ? p : floor;

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const matchKeyword = (message: string, keywords: string[]): string | undefined => {
  const text = message.toLowerCase();
  return keywords.find((k) => new RegExp(`(^|\\W)${escapeRegex(k.toLowerCase())}(\\W|$)`).test(text));
};

export const evaluateEscalation = (input: PolicyInput): PolicyOutcome => {
  const { decision, settings } = input;
  const rules = settings.escalation;
  const validDepartments = new Set(settings.departments.map((d) => d.key));
  const department =
    decision?.department && validDepartments.has(decision.department) ? decision.department : settings.fallbackDepartment;

  const sentiment = decision?.sentiment ?? null;
  const negativeStreak = sentiment === "negative" ? input.negativeStreakSoFar + 1 : 0;
  const base = { department, sentiment, negativeStreak, priority: decision?.priority ?? "normal" } as const;

  if (!decision) {
    return { ...base, escalate: true, trigger: "ai_unavailable", reason: "The AI agent was unavailable", priority: "high" };
  }

  const keyword = matchKeyword(input.customerMessage, rules.keywords);
  if (keyword) {
    return {
      ...base,
      escalate: true,
      trigger: "keyword",
      reason: `Customer asked for "${keyword}"`,
      priority: atLeast(base.priority, "normal"),
    };
  }

  if (decision.escalate) {
    return {
      ...base,
      escalate: true,
      trigger: "ai_decision",
      reason: decision.escalationReason || "The AI agent determined a human is needed",
    };
  }

  // Grounding: the AI may only state facts from the organization's own material. An answer that
  // needs outside knowledge, or cites articles it was never given, goes to a human instead.
  if (decision.answerSource === "none") {
    return { ...base, escalate: true, trigger: "ungrounded", reason: "The answer is not in the organization's knowledge base" };
  }
  if (decision.answerSource === "knowledge_base") {
    const provided = new Set(input.providedArticleIds);
    if (!decision.usedArticleIds.some((id) => provided.has(id))) {
      return {
        ...base,
        escalate: true,
        trigger: "ungrounded",
        reason: "AI answer could not be traced to a knowledge-base article",
      };
    }
  }

  if (decision.confidence < rules.minConfidence) {
    return {
      ...base,
      escalate: true,
      trigger: "low_confidence",
      reason: `AI confidence ${decision.confidence.toFixed(2)} below threshold ${rules.minConfidence}`,
    };
  }

  if (negativeStreak >= rules.negativeSentimentStreak) {
    return {
      ...base,
      escalate: true,
      trigger: "negative_sentiment",
      reason: `Customer sentiment negative for ${negativeStreak} consecutive messages`,
      priority: atLeast(base.priority, "high"),
    };
  }

  if (input.aiTurnsSoFar + 1 >= rules.maxAiTurns && !decision.resolved) {
    return {
      ...base,
      escalate: true,
      trigger: "max_turns",
      reason: `Unresolved after ${input.aiTurnsSoFar + 1} AI replies`,
    };
  }

  return { ...base, escalate: false };
};
