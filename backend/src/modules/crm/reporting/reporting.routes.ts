import { and, count, eq, gte, lt, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import { Router } from "express";
import { z } from "zod";
import { tenantOf } from "../../../core/auth/context";
import { query } from "../../../core/http";
import { withTenant, type Tx } from "../../../db/tenant";
import { badRequest } from "../../../lib/errors";
import { callLogs, emailLogs, textMessages } from "../activities/activities.schema";
import { contacts } from "../contacts/contacts.schema";
import { leads } from "../leads/leads.schema";

export const reportingRouter = Router();

const reportQuery = z.object({
  from: z.iso.date(),
  to: z.iso.date(),
  granularity: z.enum(["day", "week", "month"]).default("day"),
  userId: z.uuid().optional(),
});

/**
 * Communication activity over time, bucketed in the organization's timezone.
 * GET /api/reporting/activity?from=2026-01-01&to=2026-01-31&granularity=week
 */
reportingRouter.get("/activity", async (req, res) => {
  const { organizationId, organization } = tenantOf(req);
  const q = query(req, reportQuery);
  const from = new Date(`${q.from}T00:00:00Z`);
  const to = new Date(`${q.to}T00:00:00Z`);
  to.setUTCDate(to.getUTCDate() + 1); // inclusive end date
  if (to <= from) throw badRequest("'to' must not be before 'from'");
  if (to.getTime() - from.getTime() > 400 * 86_400_000) throw badRequest("Range is limited to 400 days");

  const tz = organization.timezone;
  const series = async (tx: Tx, table: PgTable, orgCol: AnyPgColumn, timeCol: AnyPgColumn, userCol: AnyPgColumn) => {
    const bucket = sql<string>`to_char(date_trunc(${q.granularity}, ${timeCol} at time zone ${tz}), 'YYYY-MM-DD')`;
    const conds: SQL[] = [eq(orgCol, organizationId), gte(timeCol, from), lt(timeCol, to)];
    if (q.userId) conds.push(eq(userCol, q.userId));
    return tx
      .select({ period: bucket, count: count() })
      .from(table)
      .where(and(...conds))
      .groupBy(bucket)
      .orderBy(bucket);
  };

  const data = await withTenant(organizationId, async (tx) => {
    const [emails, texts, calls] = await Promise.all([
      series(tx, emailLogs, emailLogs.organizationId, emailLogs.sentAt, emailLogs.senderId),
      series(tx, textMessages, textMessages.organizationId, textMessages.sentAt, textMessages.senderId),
      series(tx, callLogs, callLogs.organizationId, callLogs.createdAt, callLogs.senderId),
    ]);
    return { emails, textMessages: texts, calls };
  });
  res.json({ data: { ...q, timezone: tz, series: data } });
});

/** Headline counts for the dashboard. */
reportingRouter.get("/summary", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const data = await withTenant(organizationId, async (tx) => {
    const one = async (table: PgTable, orgCol: AnyPgColumn, extra?: SQL) => {
      const [r] = await tx
        .select({ n: count() })
        .from(table)
        .where(and(eq(orgCol, organizationId), extra));
      return r?.n ?? 0;
    };
    const [contactCount, leadCount, newLeads] = await Promise.all([
      one(contacts, contacts.organizationId, sql`${contacts.deletedAt} is null`),
      one(leads, leads.organizationId, sql`${leads.deletedAt} is null`),
      one(leads, leads.organizationId, sql`${leads.deletedAt} is null and ${leads.status} = 'new'`),
    ]);
    return { contacts: contactCount, leads: leadCount, newLeads };
  });
  res.json({ data });
});
