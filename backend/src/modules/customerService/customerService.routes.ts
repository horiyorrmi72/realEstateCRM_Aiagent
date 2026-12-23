import { and, arrayOverlaps, asc, count, desc, eq, gte, ilike, isNull, lt, or, sql } from "drizzle-orm";
import { Router } from "express";
import multer from "multer";
import path from "node:path";
import { z } from "zod";
import { tenantOf } from "../../core/auth/context";
import { requireRole } from "../../core/auth/middleware";
import { crudRouter } from "../../core/crud";
import { body, idParam, likePattern, page, paginationSchema, query } from "../../core/http";
import { withTenant } from "../../db/tenant";
import { badRequest, notFound } from "../../lib/errors";
import { users } from "../identity/identity.schema";
import * as convo from "./conversation.service";
import {
  conversationPriority,
  conversationStatus,
  conversations,
  escalationStatus,
  escalations,
  knowledgeArticles,
  messages,
} from "./customerService.schema";
import { searchArticles } from "./knowledgeBase.service";
import { draftsFromFile, SUPPORTED_EXTENSIONS, type ArticleDraft } from "./knowledgeImport";
import { outer } from "../../db/sql";

/** /api/customer-service: the human team's side of the AI customer-service feature. */
export const customerServiceRouter = Router();

/* ------------------------------- Conversations ----------------------------- */

const listQuery = paginationSchema.extend({
  status: z.enum(conversationStatus.enumValues).optional(),
  department: z.string().optional(),
  /** "me", "unassigned", or a user id */
  assignedTo: z.union([z.literal("me"), z.literal("unassigned"), z.uuid()]).optional(),
  priority: z.enum(conversationPriority.enumValues).optional(),
  search: z.string().trim().min(1).max(200).optional(),
});

customerServiceRouter.get("/conversations", async (req, res) => {
  const { organizationId, userId } = tenantOf(req);
  const q = query(req, listQuery);
  const where = and(
    eq(conversations.organizationId, organizationId),
    q.status ? eq(conversations.status, q.status) : undefined,
    q.department ? eq(conversations.department, q.department) : undefined,
    q.priority ? eq(conversations.priority, q.priority) : undefined,
    q.assignedTo === "me"
      ? eq(conversations.assignedToId, userId)
      : q.assignedTo === "unassigned"
        ? isNull(conversations.assignedToId)
        : q.assignedTo
          ? eq(conversations.assignedToId, q.assignedTo)
          : undefined,
    q.search
      ? or(
          ilike(conversations.customerName, likePattern(q.search)),
          ilike(conversations.customerEmail, likePattern(q.search)),
          ilike(conversations.intent, likePattern(q.search))
        )
      : undefined
  );
  const result = await withTenant(organizationId, async (tx) => {
    const lastMessage = sql<string | null>`(
      select m.content from ${messages} m where m.conversation_id = ${outer("conversations")}
      order by m.created_at desc limit 1)`;
    const [rows, [total]] = await Promise.all([
      tx
        .select({
          id: conversations.id,
          channel: conversations.channel,
          status: conversations.status,
          priority: conversations.priority,
          customerName: conversations.customerName,
          customerEmail: conversations.customerEmail,
          department: conversations.department,
          assignedToId: conversations.assignedToId,
          intent: conversations.intent,
          sentiment: conversations.sentiment,
          lastMessageAt: conversations.lastMessageAt,
          lastMessage,
          createdAt: conversations.createdAt,
        })
        .from(conversations)
        .where(where)
        // Urgent first, then most recent activity.
        .orderBy(
          sql`array_position(array['urgent','high','normal','low']::conversation_priority[], ${conversations.priority})`,
          desc(conversations.lastMessageAt)
        )
        .limit(q.limit)
        .offset(q.offset),
      tx.select({ n: count() }).from(conversations).where(where),
    ]);
    return page(rows, total?.n ?? 0, q);
  });
  res.json(result);
});

customerServiceRouter.get("/conversations/:id", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const id = idParam(req);
  const data = await withTenant(organizationId, async (tx) => {
    const [c] = await tx
      .select()
      .from(conversations)
      .where(and(eq(conversations.organizationId, organizationId), eq(conversations.id, id)));
    if (!c) throw notFound("Conversation");
    const { accessTokenHash: _secret, ...conversation } = c;
    const [msgs, escs] = await Promise.all([
      tx
        .select({
          id: messages.id,
          role: messages.role,
          content: messages.content,
          authorUserId: messages.authorUserId,
          authorName: sql<string | null>`nullif(trim(${users.firstName} || ' ' || ${users.lastName}), '')`,
          aiMetadata: messages.aiMetadata,
          createdAt: messages.createdAt,
        })
        .from(messages)
        .leftJoin(users, eq(users.id, messages.authorUserId))
        .where(and(eq(messages.organizationId, organizationId), eq(messages.conversationId, id)))
        .orderBy(asc(messages.createdAt)),
      tx
        .select()
        .from(escalations)
        .where(and(eq(escalations.organizationId, organizationId), eq(escalations.conversationId, id)))
        .orderBy(desc(escalations.createdAt)),
    ]);
    return { conversation, messages: msgs, escalations: escs };
  });
  res.json({ data });
});

customerServiceRouter.post("/conversations/:id/messages", async (req, res) => {
  const { organizationId, userId } = tenantOf(req);
  const { content } = body(req, z.object({ content: z.string().trim().min(1).max(4000) }));
  res.status(201).json({ data: await convo.agentReply(organizationId, userId, idParam(req), content) });
});

customerServiceRouter.post("/conversations/:id/assign", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const { userId } = body(req, z.object({ userId: z.uuid().nullable() }));
  await convo.assignConversation(organizationId, idParam(req), userId);
  res.status(204).end();
});

customerServiceRouter.post("/conversations/:id/escalate", async (req, res) => {
  const t = tenantOf(req);
  const input = body(
    req,
    z.object({
      department: z.string().min(1),
      reason: z.string().trim().min(3).max(500),
      priority: z.enum(conversationPriority.enumValues).default("normal"),
    })
  );
  res.status(201).json({ data: await convo.escalateManually(t.organization, t.userId, idParam(req), input) });
});

customerServiceRouter.post("/conversations/:id/resolve", async (req, res) => {
  const { organizationId } = tenantOf(req);
  await convo.resolveConversation(organizationId, idParam(req));
  res.status(204).end();
});

customerServiceRouter.post("/conversations/:id/return-to-ai", async (req, res) => {
  const { organizationId, userId } = tenantOf(req);
  await convo.returnToAi(organizationId, userId, idParam(req));
  res.status(204).end();
});

/* -------------------------------- Escalations ------------------------------ */

customerServiceRouter.get("/escalations", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const q = query(
    req,
    paginationSchema.extend({
      status: z.enum(escalationStatus.enumValues).optional(),
      department: z.string().optional(),
      deliveryStatus: z.enum(["pending", "delivered", "failed"]).optional(),
    })
  );
  const where = and(
    eq(escalations.organizationId, organizationId),
    q.status ? eq(escalations.status, q.status) : undefined,
    q.department ? eq(escalations.department, q.department) : undefined,
    q.deliveryStatus ? eq(escalations.deliveryStatus, q.deliveryStatus) : undefined
  );
  const result = await withTenant(organizationId, async (tx) => {
    const [rows, [total]] = await Promise.all([
      tx.select().from(escalations).where(where).orderBy(desc(escalations.createdAt)).limit(q.limit).offset(q.offset),
      tx.select({ n: count() }).from(escalations).where(where),
    ]);
    return page(rows, total?.n ?? 0, q);
  });
  res.json(result);
});

/* ---------------------------------- Stats ---------------------------------- */

/**
 * The numbers that show the feature's value: how many conversations the AI
 * resolved on its own (deflection), how many needed people, and where they went.
 */
customerServiceRouter.get("/stats", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const q = query(req, z.object({ from: z.iso.date().optional(), to: z.iso.date().optional() }));
  // Without an explicit end date the range is open-ended (a day ahead), so app/database clock skew
  // can never hide the newest conversations.
  const to = q.to ? new Date(`${q.to}T00:00:00Z`) : new Date(Date.now() + 86_400_000);
  if (q.to) to.setUTCDate(to.getUTCDate() + 1);
  const from = q.from ? new Date(`${q.from}T00:00:00Z`) : new Date(Date.now() - 30 * 86_400_000);

  const data = await withTenant(organizationId, async (tx) => {
    const inRange = and(
      eq(conversations.organizationId, organizationId),
      gte(conversations.createdAt, from),
      lt(conversations.createdAt, to)
    );
    const [totals] = await tx
      .select({
        total: count(),
        resolvedByAi: sql<number>`count(*) filter (where ${conversations.resolvedBy} = 'ai')::int`,
        escalated: sql<number>`count(*) filter (where exists (select 1 from ${escalations} e where e.conversation_id = ${outer("conversations")}))::int`,
        open: sql<number>`count(*) filter (where ${conversations.status} <> 'resolved')::int`,
        waitingForAgent: sql<number>`count(*) filter (where ${conversations.status} = 'waiting_for_agent')::int`,
      })
      .from(conversations)
      .where(inRange);
    const byDepartment = await tx
      .select({ department: escalations.department, count: count() })
      .from(escalations)
      .where(and(eq(escalations.organizationId, organizationId), gte(escalations.createdAt, from), lt(escalations.createdAt, to)))
      .groupBy(escalations.department);
    const byTrigger = await tx
      .select({ trigger: escalations.trigger, count: count() })
      .from(escalations)
      .where(and(eq(escalations.organizationId, organizationId), gte(escalations.createdAt, from), lt(escalations.createdAt, to)))
      .groupBy(escalations.trigger);
    const [firstResponse] = await tx
      .select({
        medianSeconds: sql<
          number | null
        >`percentile_cont(0.5) within group (order by extract(epoch from ${escalations.acknowledgedAt} - ${escalations.createdAt}))`,
      })
      .from(escalations)
      .where(
        and(
          eq(escalations.organizationId, organizationId),
          gte(escalations.createdAt, from),
          lt(escalations.createdAt, to),
          sql`${escalations.acknowledgedAt} is not null`
        )
      );
    const total = totals?.total ?? 0;
    return {
      from,
      to,
      conversations: totals,
      aiResolutionRate: total ? totals!.resolvedByAi / total : null,
      escalationRate: total ? totals!.escalated / total : null,
      escalationsByDepartment: byDepartment,
      escalationsByTrigger: byTrigger,
      medianHumanResponseSeconds: firstResponse?.medianSeconds ?? null,
    };
  });
  res.json({ data });
});

/* ------------------------------ Knowledge base ----------------------------- */

const kb = crudRouter({
  table: knowledgeArticles,
  entity: "Article",
  createSchema: z.object({
    title: z.string().trim().min(3).max(300),
    content: z.string().trim().min(10).max(50_000),
    tags: z.array(z.string().trim().min(1).max(50)).max(30).optional(),
    isPublished: z.boolean().optional(),
  }),
  searchColumns: [knowledgeArticles.title, knowledgeArticles.content],
});

/** Preview what the AI would retrieve for a customer question. */
kb.router.get("/search/preview", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const { q } = query(req, z.object({ q: z.string().trim().min(2).max(1000) }));
  res.json({ data: await withTenant(organizationId, (tx) => searchArticles(tx, organizationId, q, 5)) });
});

const kbUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 20 },
  fileFilter: (_req, file, cb) => cb(null, SUPPORTED_EXTENSIONS.includes(path.extname(file.originalname).toLowerCase())),
});

/**
 * Bulk import of the organization's own material (the AI's "training data").
 * multipart files[] (.csv question/answer, .md, .txt), or JSON { articles: [...] }.
 * Pass ?replaceSource=true to replace articles previously imported from files with the same name.
 */
kb.router.post("/import", kbUpload.array("files", 20), async (req, res) => {
  const { organizationId, userId } = tenantOf(req);
  const { replaceSource } = query(req, z.object({ replaceSource: z.stringbool().default(false) }));
  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  let drafts: ArticleDraft[];
  if (files.length) {
    drafts = files.flatMap(draftsFromFile);
  } else {
    drafts = body(
      req,
      z.object({
        articles: z
          .array(
            z.object({
              title: z.string().trim().min(3).max(300),
              content: z.string().trim().min(10).max(50_000),
              tags: z.array(z.string().trim().max(50)).max(30).default([]),
            })
          )
          .min(1),
      })
    ).articles;
  }
  if (!drafts.length) throw badRequest(`No usable content found. Supported files: ${SUPPORTED_EXTENSIONS.join(", ")}`);
  if (drafts.length > 2000) throw badRequest("Import is limited to 2,000 articles at a time");

  const inserted = await withTenant(organizationId, async (tx) => {
    if (replaceSource && files.length) {
      const sourceTags = [...new Set(files.map((f) => `source:${f.originalname}`.slice(0, 50)))];
      await tx
        .delete(knowledgeArticles)
        .where(and(eq(knowledgeArticles.organizationId, organizationId), arrayOverlaps(knowledgeArticles.tags, sourceTags)));
    }
    return tx
      .insert(knowledgeArticles)
      .values(drafts.map((d) => ({ ...d, organizationId, createdById: userId })))
      .returning({ id: knowledgeArticles.id });
  });
  res.status(201).json({ data: { imported: inserted.length } });
});

// Only admins edit the knowledge the AI answers from.
customerServiceRouter.use("/knowledge-base", (req, res, next) =>
  req.method === "GET" ? next() : requireRole("admin")(req, res, next)
);
customerServiceRouter.use("/knowledge-base", kb.router);
