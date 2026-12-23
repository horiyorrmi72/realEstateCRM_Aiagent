import { and, asc, desc, eq, gt, inArray } from "drizzle-orm";
import { withTenant, type Tx } from "../../db/tenant";
import { randomToken, safeEqual, sha256 } from "../../lib/crypto";
import { badRequest, notFound } from "../../lib/errors";
import { logger } from "../../lib/logger";
import type { Organization } from "../organizations/organizations.schema";
import { users } from "../identity/identity.schema";
import { runAgent } from "./agent/aiAgent";
import { evaluateEscalation } from "./agent/escalationPolicy";
import {
  conversations,
  escalations,
  messages,
  type Conversation,
  type ConversationPriority,
  type Escalation,
  type Message,
} from "./customerService.schema";
import type { CustomerServiceSettings } from "./customerService.settings";
import { deliverEscalation, openEscalation } from "./escalation.service";
import { searchArticles } from "./knowledgeBase.service";

/**
 * Conversation lifecycle and the AI loop.
 *
 *   customer message -> [tx] store, load context -> LLM (outside tx)
 *                    -> [tx] re-check state, apply escalation policy, store reply
 *                    -> deliver escalation (outside tx)
 *
 * The second transaction re-reads the conversation under a row lock, so if a
 * human took over while the model was thinking, the AI reply is dropped
 * instead of talking over the human.
 */
type OrgLike = Pick<Organization, "id" | "name" | "featureSettings">;

const settingsOf = (org: OrgLike): CustomerServiceSettings => org.featureSettings.customerService;

/** Message fields safe to show the customer. */
export interface PublicMessage {
  id: string;
  role: Message["role"];
  content: string;
  authorName: string | null;
  createdAt: Date;
}

const publicMessages = async (tx: Tx, orgId: string, conversationId: string, after?: Date): Promise<PublicMessage[]> =>
  tx
    .select({
      id: messages.id,
      role: messages.role,
      content: messages.content,
      authorName: users.firstName,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .leftJoin(users, eq(users.id, messages.authorUserId))
    .where(
      and(
        eq(messages.organizationId, orgId),
        eq(messages.conversationId, conversationId),
        after ? gt(messages.createdAt, after) : undefined
      )
    )
    .orderBy(asc(messages.createdAt))
    .limit(500);

const lockConversation = async (tx: Tx, orgId: string, conversationId: string): Promise<Conversation> => {
  const [c] = await tx
    .select()
    .from(conversations)
    .where(and(eq(conversations.organizationId, orgId), eq(conversations.id, conversationId)))
    .for("update");
  if (!c) throw notFound("Conversation");
  return c;
};

/* ------------------------------ Customer side ------------------------------ */

export interface StartConversationInput {
  customerName?: string;
  customerEmail?: string;
  customerPhone?: string;
  externalCustomerId?: string;
  channel?: Conversation["channel"];
  metadata?: Record<string, unknown>;
}

/** Creates a conversation, posts the greeting, and returns the customer's access token (shown once). */
export const startConversation = async (org: OrgLike, input: StartConversationInput) => {
  const token = randomToken(32);
  const result = await withTenant(org.id, async (tx) => {
    const [conversation] = await tx
      .insert(conversations)
      .values({
        organizationId: org.id,
        channel: input.channel ?? "web_chat",
        customerName: input.customerName,
        customerEmail: input.customerEmail?.toLowerCase(),
        customerPhone: input.customerPhone,
        externalCustomerId: input.externalCustomerId,
        metadata: input.metadata ?? {},
        accessTokenHash: sha256(token),
      })
      .returning();
    await tx.insert(messages).values({
      organizationId: org.id,
      conversationId: conversation!.id,
      role: "ai",
      content: settingsOf(org).greeting,
    });
    return { conversation: conversation!, messages: await publicMessages(tx, org.id, conversation!.id) };
  });
  return { ...result, token };
};

/** Verifies the customer's conversation token in constant time. */
export const authorizeCustomer = (orgId: string, conversationId: string, token: string) =>
  withTenant(orgId, async (tx) => {
    const [c] = await tx
      .select({ id: conversations.id, hash: conversations.accessTokenHash, status: conversations.status })
      .from(conversations)
      .where(and(eq(conversations.organizationId, orgId), eq(conversations.id, conversationId)));
    if (!c || !safeEqual(c.hash, sha256(token))) throw notFound("Conversation");
    return { id: c.id, status: c.status };
  });

export const listCustomerMessages = (orgId: string, conversationId: string, after?: Date) =>
  withTenant(orgId, (tx) => publicMessages(tx, orgId, conversationId, after));

const HANDOFF_NOTICE = (deptName: string) =>
  `I'm connecting you with our ${deptName} team. A team member will reply here as soon as possible.`;

/** Handles one customer message end to end. Returns the messages created by this turn. */
export const handleCustomerMessage = async (org: OrgLike, conversationId: string, content: string) => {
  const orgId = org.id;
  const settings = settingsOf(org);

  // 1. Store the message; decide whether the AI should answer at all.
  const prep = await withTenant(orgId, async (tx) => {
    const convo = await lockConversation(tx, orgId, conversationId);
    if (convo.status === "resolved") {
      await tx
        .update(conversations)
        .set({ status: "ai_active", resolvedAt: null, resolvedBy: null })
        .where(eq(conversations.id, convo.id));
      convo.status = "ai_active";
    }
    const [customerMsg] = await tx
      .insert(messages)
      .values({ organizationId: orgId, conversationId, role: "customer", content })
      .returning();
    await tx.update(conversations).set({ lastMessageAt: new Date() }).where(eq(conversations.id, convo.id));

    if (convo.status !== "ai_active") return { convo, customerMsg: customerMsg!, aiShouldReply: false as const };

    const history = await tx
      .select({ role: messages.role, content: messages.content })
      .from(messages)
      .where(and(eq(messages.organizationId, orgId), eq(messages.conversationId, conversationId)))
      .orderBy(desc(messages.createdAt))
      .limit(settings.historyWindow);
    const articles = await searchArticles(tx, orgId, content);
    return { convo, customerMsg: customerMsg!, aiShouldReply: true as const, history: history.reverse(), articles };
  });

  if (!prep.aiShouldReply) {
    // A human owns the conversation; the message waits in their queue.
    return { messages: [toPublic(prep.customerMsg)], status: prep.convo.status };
  }

  // 2. Ask the model (slow, outside any transaction).
  const run = await runAgent(
    {
      organizationName: org.name,
      settings,
      articles: prep.articles,
      customer: { name: prep.convo.customerName, email: prep.convo.customerEmail },
    },
    prep.history
  );

  // 3. Apply policy and persist the outcome.
  const outcome = await withTenant(orgId, async (tx) => {
    const convo = await lockConversation(tx, orgId, conversationId);
    if (convo.status !== "ai_active") return { created: [] as Message[], status: convo.status, escalation: null };

    const policy = evaluateEscalation({
      decision: run?.decision ?? null,
      customerMessage: content,
      aiTurnsSoFar: convo.aiTurns,
      negativeStreakSoFar: convo.negativeStreak,
      settings,
      providedArticleIds: prep.articles.map((a) => a.id),
    });
    const dept = settings.departments.find((d) => d.key === policy.department);
    // When a rule (not the AI) forced the hand-off, the AI's reply may not mention it: send a clear notice instead.
    const replyText =
      policy.escalate && policy.trigger !== "ai_decision" ? HANDOFF_NOTICE(dept?.name ?? "support") : run!.decision.reply;

    const [aiMsg] = await tx
      .insert(messages)
      .values({
        organizationId: orgId,
        conversationId,
        role: "ai",
        content: replyText,
        aiMetadata: run
          ? {
              intent: run.decision.intent,
              sentiment: run.decision.sentiment,
              confidence: run.decision.confidence,
              articleIds: run.decision.usedArticleIds,
              model: run.model,
              latencyMs: run.latencyMs,
            }
          : undefined,
      })
      .returning();

    await tx
      .update(conversations)
      .set({
        aiTurns: convo.aiTurns + 1,
        negativeStreak: policy.negativeStreak,
        intent: run?.decision.intent ?? convo.intent,
        sentiment: policy.sentiment ?? convo.sentiment,
        priority: policy.priority,
        lastMessageAt: new Date(),
      })
      .where(eq(conversations.id, convo.id));

    let escalation: Escalation | null = null;
    if (policy.escalate) {
      escalation = await openEscalation(tx, orgId, settings, {
        conversationId,
        department: policy.department,
        trigger: policy.trigger!,
        reason: policy.reason!,
        priority: policy.priority,
        summary: run?.decision.handoffSummary ?? (await fallbackSummary(tx, orgId, conversationId)),
      });
    }
    return { created: [aiMsg!], status: escalation ? ("waiting_for_agent" as const) : convo.status, escalation };
  });

  if (outcome.escalation) {
    // Fire-and-forget: delivery failures are recorded on the escalation, never surfaced to the customer.
    void deliverEscalation(orgId, org.name, outcome.escalation).catch((err) =>
      logger.error("Escalation delivery crashed", { err })
    );
  }

  return { messages: [toPublic(prep.customerMsg), ...outcome.created.map(toPublic)], status: outcome.status };
};

const toPublic = (m: Message): PublicMessage => ({
  id: m.id,
  role: m.role,
  content: m.content,
  authorName: null,
  createdAt: m.createdAt,
});

/** Used when the AI is down or a rule forced the hand-off: the last customer messages. */
const fallbackSummary = async (tx: Tx, orgId: string, conversationId: string) => {
  const recent = await tx
    .select({ content: messages.content })
    .from(messages)
    .where(and(eq(messages.organizationId, orgId), eq(messages.conversationId, conversationId), eq(messages.role, "customer")))
    .orderBy(desc(messages.createdAt))
    .limit(3);
  return `Recent customer messages:\n${recent
    .reverse()
    .map((m) => `- ${m.content.slice(0, 300)}`)
    .join("\n")}`;
};

export const closeByCustomer = (orgId: string, conversationId: string) =>
  withTenant(orgId, async (tx) => {
    const convo = await lockConversation(tx, orgId, conversationId);
    if (convo.status === "resolved") return;
    // Closed by the customer without ever reaching a human = resolved by the AI.
    const reachedHuman = convo.status !== "ai_active";
    await tx
      .update(conversations)
      .set({ status: "resolved", resolvedAt: new Date(), resolvedBy: reachedHuman ? "customer" : "ai" })
      .where(eq(conversations.id, convo.id));
    await resolveOpenEscalations(tx, orgId, conversationId);
  });

/* -------------------------------- Agent side ------------------------------- */

const resolveOpenEscalations = (tx: Tx, orgId: string, conversationId: string) =>
  tx
    .update(escalations)
    .set({ status: "resolved", resolvedAt: new Date() })
    .where(
      and(
        eq(escalations.organizationId, orgId),
        eq(escalations.conversationId, conversationId),
        inArray(escalations.status, ["open", "acknowledged"])
      )
    );

/** A human replies. They take ownership; open escalations are acknowledged. */
export const agentReply = (orgId: string, agentId: string, conversationId: string, content: string) =>
  withTenant(orgId, async (tx) => {
    const convo = await lockConversation(tx, orgId, conversationId);
    const [msg] = await tx
      .insert(messages)
      .values({ organizationId: orgId, conversationId, role: "agent", content, authorUserId: agentId })
      .returning();
    await tx
      .update(conversations)
      .set({
        status: "agent_active",
        assignedToId: convo.assignedToId ?? agentId,
        lastMessageAt: new Date(),
        resolvedAt: null,
        resolvedBy: null,
      })
      .where(eq(conversations.id, convo.id));
    await tx
      .update(escalations)
      .set({ status: "acknowledged", acknowledgedAt: new Date() })
      .where(
        and(eq(escalations.organizationId, orgId), eq(escalations.conversationId, conversationId), eq(escalations.status, "open"))
      );
    return msg!;
  });

export const assignConversation = (orgId: string, conversationId: string, assigneeId: string | null) =>
  withTenant(orgId, async (tx) => {
    if (assigneeId) {
      const [u] = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.organizationId, orgId), eq(users.id, assigneeId), eq(users.isActive, true)));
      if (!u) throw badRequest("Assignee not found in this organization");
    }
    await lockConversation(tx, orgId, conversationId);
    await tx
      .update(conversations)
      .set({ assignedToId: assigneeId })
      .where(and(eq(conversations.organizationId, orgId), eq(conversations.id, conversationId)));
  });

/** Manual escalation or transfer to another department, by a team member. */
export const escalateManually = async (
  org: OrgLike,
  actorId: string,
  conversationId: string,
  input: { department: string; reason: string; priority: ConversationPriority }
) => {
  const settings = settingsOf(org);
  if (!settings.departments.some((d) => d.key === input.department)) throw badRequest("Unknown department");
  const escalation = await withTenant(org.id, async (tx) => {
    await lockConversation(tx, org.id, conversationId);
    await resolveOpenEscalations(tx, org.id, conversationId);
    await tx.insert(messages).values({
      organizationId: org.id,
      conversationId,
      role: "system",
      content: `Transferred to ${input.department}: ${input.reason}`,
      authorUserId: actorId,
    });
    return openEscalation(tx, org.id, settings, {
      conversationId,
      department: input.department,
      trigger: "manual",
      reason: input.reason,
      priority: input.priority,
      summary: await fallbackSummary(tx, org.id, conversationId),
    });
  });
  void deliverEscalation(org.id, org.name, escalation).catch((err) => logger.error("Escalation delivery crashed", { err }));
  return escalation;
};

export const resolveConversation = (orgId: string, conversationId: string) =>
  withTenant(orgId, async (tx) => {
    const convo = await lockConversation(tx, orgId, conversationId);
    await tx
      .update(conversations)
      .set({
        status: "resolved",
        resolvedAt: new Date(),
        resolvedBy: convo.status === "ai_active" ? "ai" : "agent",
      })
      .where(eq(conversations.id, convo.id));
    await resolveOpenEscalations(tx, orgId, conversationId);
  });

/** Gives the conversation back to the AI (e.g. after a human handled the exception). */
export const returnToAi = (orgId: string, actorId: string, conversationId: string) =>
  withTenant(orgId, async (tx) => {
    await lockConversation(tx, orgId, conversationId);
    await resolveOpenEscalations(tx, orgId, conversationId);
    await tx.insert(messages).values({
      organizationId: orgId,
      conversationId,
      role: "system",
      content: "Conversation handed back to the AI assistant",
      authorUserId: actorId,
    });
    await tx
      .update(conversations)
      .set({ status: "ai_active", negativeStreak: 0, aiTurns: 0, resolvedAt: null, resolvedBy: null })
      .where(and(eq(conversations.organizationId, orgId), eq(conversations.id, conversationId)));
  });
