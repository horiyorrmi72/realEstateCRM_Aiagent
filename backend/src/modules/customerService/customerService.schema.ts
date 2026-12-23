import { sql } from "drizzle-orm";
import { boolean, customType, index, integer, jsonb, pgEnum, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { primaryId, timestamps } from "../../db/columns";
import { organizationId, tenantPolicies } from "../../db/tenantColumns";
import { users } from "../identity/identity.schema";

const tz = () => timestamp({ withTimezone: true, mode: "date" });
const tsvector = customType<{ data: string }>({ dataType: () => "tsvector" });

/* ------------------------------ Knowledge base ----------------------------- */

export const knowledgeArticles = pgTable(
  "knowledge_articles",
  {
    id: primaryId(),
    organizationId: organizationId(),
    title: text().notNull(),
    content: text().notNull(),
    tags: text()
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    isPublished: boolean().notNull().default(true),
    searchVector: tsvector().generatedAlwaysAs(
      sql`setweight(to_tsvector('simple', coalesce(title, '')), 'A') || setweight(to_tsvector('simple', coalesce(content, '')), 'B')`
    ),
    createdById: uuid().references(() => users.id, { onDelete: "set null" }),
    ...timestamps(),
  },
  (t) => [index().using("gin", t.searchVector), index().on(t.organizationId), ...tenantPolicies()]
);

/* ------------------------------- Conversations ----------------------------- */

export const conversationChannel = pgEnum("conversation_channel", ["web_chat", "api", "sms", "email"]);
/**
 * ai_active:         the AI is handling the conversation
 * waiting_for_agent: escalated, waiting for a human to pick it up
 * agent_active:      a human has replied and owns the conversation
 * resolved:          closed
 */
export const conversationStatus = pgEnum("conversation_status", ["ai_active", "waiting_for_agent", "agent_active", "resolved"]);
export const conversationPriority = pgEnum("conversation_priority", ["low", "normal", "high", "urgent"]);
export const sentiment = pgEnum("sentiment", ["positive", "neutral", "negative"]);
export const resolvedBy = pgEnum("resolved_by", ["ai", "agent", "customer"]);

export type ConversationStatus = (typeof conversationStatus.enumValues)[number];
export type ConversationPriority = (typeof conversationPriority.enumValues)[number];
export type Sentiment = (typeof sentiment.enumValues)[number];

export const conversations = pgTable(
  "conversations",
  {
    id: primaryId(),
    organizationId: organizationId(),
    channel: conversationChannel().notNull().default("web_chat"),
    status: conversationStatus().notNull().default("ai_active"),
    priority: conversationPriority().notNull().default("normal"),
    customerName: text(),
    customerEmail: text(),
    customerPhone: text(),
    externalCustomerId: text(),
    /** sha256 of the token the customer's browser uses to access this conversation. */
    accessTokenHash: text().notNull(),
    department: text(),
    assignedToId: uuid().references(() => users.id, { onDelete: "set null" }),
    intent: text(),
    sentiment: sentiment(),
    aiTurns: integer().notNull().default(0),
    negativeStreak: integer().notNull().default(0),
    lastMessageAt: tz().notNull().defaultNow(),
    resolvedAt: tz(),
    resolvedBy: resolvedBy(),
    metadata: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    ...timestamps(),
  },
  (t) => [
    index().on(t.organizationId, t.status, t.lastMessageAt),
    index().on(t.organizationId, t.assignedToId),
    ...tenantPolicies(),
  ]
);

export const messageRole = pgEnum("message_role", ["customer", "ai", "agent", "system"]);
export type MessageRole = (typeof messageRole.enumValues)[number];

export interface AiMessageMetadata {
  intent?: string;
  sentiment?: Sentiment;
  confidence?: number;
  articleIds?: string[];
  model?: string;
  latencyMs?: number;
}

export const messages = pgTable(
  "messages",
  {
    id: primaryId(),
    organizationId: organizationId(),
    conversationId: uuid()
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    role: messageRole().notNull(),
    content: text().notNull(),
    authorUserId: uuid().references(() => users.id, { onDelete: "set null" }),
    aiMetadata: jsonb().$type<AiMessageMetadata>(),
    createdAt: tz().notNull().defaultNow(),
  },
  (t) => [index().on(t.conversationId, t.createdAt), ...tenantPolicies()]
);

/* -------------------------------- Escalations ------------------------------ */

export const escalationTrigger = pgEnum("escalation_trigger", [
  "ai_decision",
  "keyword",
  "low_confidence",
  "ungrounded",
  "negative_sentiment",
  "max_turns",
  "ai_unavailable",
  "manual",
]);
export const escalationStatus = pgEnum("escalation_status", ["open", "acknowledged", "resolved"]);
export const deliveryStatus = pgEnum("delivery_status", ["pending", "delivered", "failed"]);
export const escalationChannel = pgEnum("escalation_channel", ["human_queue", "email", "webhook"]);

export type EscalationTrigger = (typeof escalationTrigger.enumValues)[number];

export const escalations = pgTable(
  "escalations",
  {
    id: primaryId(),
    organizationId: organizationId(),
    conversationId: uuid()
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    department: text().notNull(),
    channel: escalationChannel().notNull(),
    target: text(),
    trigger: escalationTrigger().notNull(),
    reason: text().notNull(),
    priority: conversationPriority().notNull().default("normal"),
    /** AI-written hand-off brief so the human does not have to read the whole transcript. */
    summary: text(),
    status: escalationStatus().notNull().default("open"),
    deliveryStatus: deliveryStatus().notNull().default("pending"),
    deliveryError: text(),
    assignedToId: uuid().references(() => users.id, { onDelete: "set null" }),
    acknowledgedAt: tz(),
    resolvedAt: tz(),
    ...timestamps(),
  },
  (t) => [index().on(t.organizationId, t.status, t.createdAt), index().on(t.conversationId), ...tenantPolicies()]
);

export type KnowledgeArticle = typeof knowledgeArticles.$inferSelect;
export type Conversation = typeof conversations.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type Escalation = typeof escalations.$inferSelect;
