import { and, count, eq, inArray, lte, sql } from "drizzle-orm";
import { env } from "../../config/env";
import { intervalWorker } from "../../core/intervalWorker";
import { withSystem, withTenant } from "../../db/tenant";
import { logger } from "../../lib/logger";
import { organizations, type Organization } from "../organizations/organizations.schema";
import { getWebhookBaseUrl } from "../organizations/organizations.service";
import { buildAgentBrief } from "./agentBrief";
import { isBookingAvailable } from "./booking.service";
import { dial, DialError } from "./callServer.client";
import { isWithinWindow } from "./callWindow";
import { outboundContacts } from "./leadQualifier.schema";

/**
 * Database-backed dialing queue, replacing the old in-memory batch loop:
 * survives restarts, is fair across tenants, and is safe with several API
 * instances (rows are claimed with FOR UPDATE SKIP LOCKED).
 *
 * Each tick:
 *   1. Requeue contacts stuck in "dialing" (no webhook within STUCK_MINUTES).
 *   2. Claim due contacts of organizations that have the feature on, are
 *      inside their call window, and are below their concurrency (batchSize).
 *   3. Dial outside the transaction; on failure schedule a retry or give up.
 */
const SCAN_LIMIT = 500;
const STUCK_MINUTES = 30;

interface Claimed {
  id: string;
  organizationId: string;
  name: string;
  email: string | null;
  phoneNumber: string;
  attempts: number;
}

const claimDueContacts = () =>
  withSystem(async (tx) => {
    const due = await tx
      .select({
        id: outboundContacts.id,
        organizationId: outboundContacts.organizationId,
        name: outboundContacts.name,
        email: outboundContacts.email,
        phoneNumber: outboundContacts.phoneNumber,
        attempts: outboundContacts.attempts,
      })
      .from(outboundContacts)
      .where(
        and(inArray(outboundContacts.status, ["pending", "retry_scheduled"]), lte(outboundContacts.nextAttemptAt, new Date()))
      )
      .orderBy(outboundContacts.nextAttemptAt)
      .limit(SCAN_LIMIT)
      .for("update", { of: outboundContacts, skipLocked: true });
    if (!due.length) return { claimed: [] as Claimed[], orgs: new Map<string, Organization>() };

    const orgIds = [...new Set(due.map((d) => d.organizationId))];
    const orgRows = await tx.select().from(organizations).where(inArray(organizations.id, orgIds));
    const inFlight = await tx
      .select({ organizationId: outboundContacts.organizationId, n: count() })
      .from(outboundContacts)
      .where(and(inArray(outboundContacts.organizationId, orgIds), eq(outboundContacts.status, "dialing")))
      .groupBy(outboundContacts.organizationId);

    const now = new Date();
    const capacity = new Map<string, number>();
    for (const org of orgRows) {
      const s = org.featureSettings.leadQualifier;
      const eligible =
        org.status === "active" &&
        org.enabledFeatures.includes("leadQualifier") &&
        isWithinWindow(now, org.timezone, s.callWindow);
      const busy = inFlight.find((f) => f.organizationId === org.id)?.n ?? 0;
      capacity.set(org.id, eligible ? Math.max(0, s.batchSize - busy) : 0);
    }

    const claimed = due.filter((d) => {
      const left = capacity.get(d.organizationId) ?? 0;
      if (left <= 0) return false;
      capacity.set(d.organizationId, left - 1);
      return true;
    });
    if (claimed.length) {
      await tx
        .update(outboundContacts)
        .set({
          status: "dialing",
          attempts: sql`${outboundContacts.attempts} + 1`,
          lastAttemptAt: now,
          lastError: null,
        })
        .where(
          inArray(
            outboundContacts.id,
            claimed.map((c) => c.id)
          )
        );
    }
    return { claimed, orgs: new Map(orgRows.map((o) => [o.id, o])) };
  });

/** Contacts whose call never reported back are treated as unanswered and retried. */
const requeueStuck = () =>
  withSystem((tx) =>
    tx
      .update(outboundContacts)
      .set({ status: "retry_scheduled", nextAttemptAt: new Date(), lastError: "No result received from call server" })
      .where(
        and(
          eq(outboundContacts.status, "dialing"),
          lte(outboundContacts.lastAttemptAt, sql`now() - make_interval(mins => ${STUCK_MINUTES})`)
        )
      )
  );

/** Shared by the dialer and the webhook handler: schedule another try, or give up. */
export const scheduleRetryOrGiveUp = async (
  organizationId: string,
  contactId: string,
  attempts: number,
  settings: { maxAttempts: number; retryDelayMinutes: number },
  reason: string,
  finalStatus: "no_answer" | "failed" = "no_answer"
) => {
  const exhausted = attempts >= settings.maxAttempts;
  await withTenant(organizationId, (tx) =>
    tx
      .update(outboundContacts)
      .set(
        exhausted
          ? { status: finalStatus, lastError: reason }
          : {
              status: "retry_scheduled",
              lastError: reason,
              nextAttemptAt: new Date(Date.now() + settings.retryDelayMinutes * 60_000),
            }
      )
      .where(and(eq(outboundContacts.organizationId, organizationId), eq(outboundContacts.id, contactId)))
  );
};

const tick = async () => {
  await requeueStuck();
  const { claimed, orgs } = await claimDueContacts();
  if (!claimed.length) return;
  logger.info("Dialing contacts", { count: claimed.length });

  await Promise.all(
    claimed.map(async (c) => {
      const org = orgs.get(c.organizationId)!;
      const s = org.featureSettings.leadQualifier;
      const attempts = c.attempts + 1;
      try {
        const callServerUrl = s.callServerUrl ?? env.DEFAULT_CALL_SERVER_URL;
        if (!callServerUrl) throw new DialError("No call server configured for this organization", false);
        const base = await withSystem((tx) => getWebhookBaseUrl(tx, c.organizationId));
        const agent = buildAgentBrief({
          organizationName: org.name,
          timezone: org.timezone,
          settings: s,
          contact: { id: c.id, name: c.name, email: c.email },
          webhookBase: base,
          bookingAvailable: await isBookingAvailable(org),
        });
        await dial({
          agent,
          callServerUrl,
          name: c.name,
          phoneNumber: c.phoneNumber,
          email: c.email,
          agentId: s.outboundAgentId,
          fromNumber: s.fromNumber,
          metadata: { organizationId: c.organizationId, outboundContactId: c.id },
          webhooks: {
            callStarted: `${base}/lead-qualifier/call-started`,
            callCompleted: `${base}/lead-qualifier/call-completed`,
          },
        });
      } catch (err) {
        const retryable = err instanceof DialError ? err.retryable : true;
        const reason = err instanceof Error ? err.message : String(err);
        logger.warn("Dial failed", { contactId: c.id, organizationId: c.organizationId, reason, retryable });
        await scheduleRetryOrGiveUp(c.organizationId, c.id, retryable ? attempts : Number.MAX_SAFE_INTEGER, s, reason, "failed");
      }
    })
  );
};

export const callScheduler = intervalWorker(
  "lead-qualifier:call-scheduler",
  env.CALL_SCHEDULER_TICK_SECONDS * 1000,
  tick,
  env.CALL_SCHEDULER_ENABLED
);
