import { and, arrayContains, asc, eq, isNull, sql } from "drizzle-orm";
import { env } from "../../config/env";
import { withTenant, type Tx } from "../../db/tenant";
import { assertPublicUrl, httpJson } from "../../integrations/http";
import { isMailerConfigured, sendMail } from "../../integrations/mailer";
import { logger } from "../../lib/logger";
import { users } from "../identity/identity.schema";
import type { CustomerServiceSettings, Department } from "./customerService.settings";
import {
  conversations,
  escalations,
  type ConversationPriority,
  type Escalation,
  type EscalationTrigger,
} from "./customerService.schema";
import { outer } from "../../db/sql";

/**
 * Escalation = handing a conversation from the AI to people.
 *
 * openEscalation() runs inside the caller's transaction: it records the
 * escalation, moves the conversation to waiting_for_agent and, for the
 * human_queue channel, assigns the least-loaded available team member in
 * that department. deliverEscalation() runs after commit and performs slow
 * external I/O (email / webhook), recording the delivery outcome.
 */
export interface OpenEscalationInput {
  conversationId: string;
  department: string;
  trigger: EscalationTrigger;
  reason: string;
  priority: ConversationPriority;
  summary: string | null;
}

const findDepartment = (settings: CustomerServiceSettings, key: string): Department =>
  settings.departments.find((d) => d.key === key) ??
  settings.departments.find((d) => d.key === settings.fallbackDepartment) ??
  settings.departments[0]!;

/** Least-loaded active, available member of the department (or any admin as a last resort). */
const pickAssignee = async (tx: Tx, orgId: string, department: string): Promise<string | null> => {
  const openLoad = sql<number>`(
    select count(*) from ${conversations} c
    where c.assigned_to_id = ${outer("users")} and c.status in ('waiting_for_agent', 'agent_active')
  )`;
  const candidates = (dept: boolean) =>
    tx
      .select({ id: users.id })
      .from(users)
      .where(
        and(
          eq(users.organizationId, orgId),
          isNull(users.deletedAt),
          eq(users.isActive, true),
          eq(users.isAvailable, true),
          dept ? arrayContains(users.departments, [department]) : eq(users.role, "admin")
        )
      )
      .orderBy(asc(openLoad), asc(users.lastLoginAt))
      .limit(1);
  const [inDept] = await candidates(true);
  if (inDept) return inDept.id;
  const [admin] = await candidates(false);
  return admin?.id ?? null;
};

export const openEscalation = async (
  tx: Tx,
  orgId: string,
  settings: CustomerServiceSettings,
  input: OpenEscalationInput
): Promise<Escalation> => {
  const dept = findDepartment(settings, input.department);
  const assignedToId = dept.channel === "human_queue" ? await pickAssignee(tx, orgId, dept.key) : null;

  const [escalation] = await tx
    .insert(escalations)
    .values({
      organizationId: orgId,
      conversationId: input.conversationId,
      department: dept.key,
      channel: dept.channel,
      target: dept.target,
      trigger: input.trigger,
      reason: input.reason,
      priority: input.priority,
      summary: input.summary,
      assignedToId,
      // The in-app queue is delivered by being written; external channels are delivered after commit.
      deliveryStatus: dept.channel === "human_queue" ? "delivered" : "pending",
    })
    .returning();

  await tx
    .update(conversations)
    .set({
      status: "waiting_for_agent",
      department: dept.key,
      priority: input.priority,
      ...(assignedToId ? { assignedToId } : {}),
    })
    .where(and(eq(conversations.organizationId, orgId), eq(conversations.id, input.conversationId)));

  return escalation!;
};

const conversationLink = (conversationId: string) =>
  `${env.APP_BASE_URL.replace(/\/$/, "")}/app/customer-service/inbox/${conversationId}`;

const describe = (e: Escalation, organizationName: string) =>
  [
    `[${organizationName}] ${e.priority.toUpperCase()} support escalation to ${e.department}`,
    `Reason: ${e.reason}`,
    e.summary ? `Summary: ${e.summary}` : undefined,
    `Open conversation: ${conversationLink(e.conversationId)}`,
  ]
    .filter(Boolean)
    .join("\n");

/** Delivers an escalation through its external channel and records the outcome. Never throws. */
export const deliverEscalation = async (orgId: string, organizationName: string, escalation: Escalation): Promise<void> => {
  if (escalation.channel === "human_queue") {
    await notifyAssignee(orgId, organizationName, escalation);
    return;
  }
  let error: string | null = null;
  try {
    if (!escalation.target) throw new Error(`No target configured for the ${escalation.department} department`);
    const text = describe(escalation, organizationName);
    if (escalation.channel === "email") {
      await sendMail({ to: escalation.target, subject: text.split("\n")[0]!, text });
    } else {
      await assertPublicUrl(escalation.target);
      // `text` makes the payload render in Slack/Teams/Discord-compatible incoming webhooks.
      await httpJson(escalation.target, {
        json: {
          text,
          escalation: {
            id: escalation.id,
            conversationId: escalation.conversationId,
            department: escalation.department,
            priority: escalation.priority,
            trigger: escalation.trigger,
            reason: escalation.reason,
            summary: escalation.summary,
            url: conversationLink(escalation.conversationId),
            createdAt: escalation.createdAt,
          },
        },
        timeoutMs: 10_000,
      });
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    logger.warn("Escalation delivery failed", { escalationId: escalation.id, channel: escalation.channel, error });
  }
  await withTenant(orgId, (tx) =>
    tx
      .update(escalations)
      .set({ deliveryStatus: error ? "failed" : "delivered", deliveryError: error })
      .where(and(eq(escalations.organizationId, orgId), eq(escalations.id, escalation.id)))
  );
};

/** Best-effort email to the assigned team member, when SMTP is configured. */
const notifyAssignee = async (orgId: string, organizationName: string, escalation: Escalation) => {
  if (!escalation.assignedToId || !isMailerConfigured()) return;
  try {
    const [assignee] = await withTenant(orgId, (tx) =>
      tx
        .select({ email: users.email, firstName: users.firstName })
        .from(users)
        .where(and(eq(users.organizationId, orgId), eq(users.id, escalation.assignedToId!)))
    );
    if (!assignee) return;
    const text = describe(escalation, organizationName);
    await sendMail({ to: assignee.email, subject: text.split("\n")[0]!, text: `Hi ${assignee.firstName},\n\n${text}` });
  } catch (err) {
    logger.warn("Assignee notification failed", { err, escalationId: escalation.id });
  }
};
