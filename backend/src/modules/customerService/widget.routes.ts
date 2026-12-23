import { Router, type Request } from "express";
import { z } from "zod";
import { body, query } from "../../core/http";
import { clientIp, rateLimit } from "../../core/rateLimit";
import { forbidden, notFound } from "../../lib/errors";
import type { Organization } from "../organizations/organizations.schema";
import { findByPublicKey } from "../organizations/organizations.service";
import * as convo from "./conversation.service";

/**
 * /api/widget/:publicKey/...: the public, customer-facing chat API used by
 * the embeddable widget (public/chat-widget.js) or any custom frontend.
 *
 * Auth model: the public key identifies the organization (it is not a secret);
 * each conversation is protected by a random token returned when it is
 * created and sent back in the X-Conversation-Token header.
 */
export const widgetRouter = Router({ mergeParams: true });

const keyParams = z.object({ publicKey: z.string().regex(/^pk_[A-Za-z0-9_-]{10,64}$/) });

/** Resolves the organization and enforces feature opt-in and allowed origins. */
const resolveOrg = async (req: Request): Promise<Organization> => {
  const parsed = keyParams.safeParse(req.params);
  if (!parsed.success) throw notFound("Chat");
  const org = await findByPublicKey(parsed.data.publicKey);
  if (!org || !org.enabledFeatures.includes("customerService")) throw notFound("Chat");
  const allowed = org.featureSettings.customerService.widget.allowedOrigins;
  const origin = req.headers.origin;
  if (allowed.length && origin && !allowed.some((a) => new URL(a).origin === origin)) {
    throw forbidden("This site is not allowed to use this chat");
  }
  return org;
};

const conversationToken = (req: Request) => {
  const token = req.headers["x-conversation-token"];
  if (typeof token !== "string" || token.length < 20) throw notFound("Conversation");
  return token;
};

const startLimiter = rateLimit({
  windowMs: 10 * 60_000,
  max: 10,
  key: (req) => `widget-start:${clientIp(req)}:${req.params.publicKey}`,
});
// Bounds LLM spend per visitor.
const messageLimiter = rateLimit({
  windowMs: 60_000,
  max: 20,
  key: (req) => `widget-msg:${clientIp(req)}:${req.params.publicKey}`,
});

widgetRouter.get("/config", async (req, res) => {
  const org = await resolveOrg(req);
  const s = org.featureSettings.customerService;
  res.json({
    data: {
      organizationName: org.name,
      assistantName: s.assistantName,
      greeting: s.greeting,
      primaryColor: s.widget.primaryColor,
    },
  });
});

widgetRouter.post("/conversations", startLimiter, async (req, res) => {
  const org = await resolveOrg(req);
  const input = body(
    req,
    z
      .object({
        name: z.string().trim().min(1).max(120).optional(),
        email: z.email().optional(),
        phone: z.string().trim().max(30).optional(),
        externalCustomerId: z.string().trim().max(200).optional(),
        message: z.string().trim().min(1).max(4000).optional(),
        metadata: z.record(z.string().max(60), z.union([z.string().max(500), z.number(), z.boolean()])).optional(),
      })
      .strict()
  );
  const started = await convo.startConversation(org, {
    customerName: input.name,
    customerEmail: input.email,
    customerPhone: input.phone,
    externalCustomerId: input.externalCustomerId,
    metadata: input.metadata,
  });
  let messages = started.messages;
  let status: string = started.conversation.status;
  if (input.message) {
    const turn = await convo.handleCustomerMessage(org, started.conversation.id, input.message);
    messages = [...messages, ...turn.messages];
    status = turn.status;
  }
  res.status(201).json({ data: { conversationId: started.conversation.id, token: started.token, status, messages } });
});

widgetRouter.post("/conversations/:conversationId/messages", messageLimiter, async (req, res) => {
  const org = await resolveOrg(req);
  const { conversationId } = z.object({ conversationId: z.uuid() }).parse(req.params);
  await convo.authorizeCustomer(org.id, conversationId, conversationToken(req));
  const { content } = body(req, z.object({ content: z.string().trim().min(1).max(4000) }).strict());
  res.status(201).json({ data: await convo.handleCustomerMessage(org, conversationId, content) });
});

/** Poll for new messages (human agent replies). Pass ?after=<createdAt of the last message seen>. */
widgetRouter.get("/conversations/:conversationId/messages", async (req, res) => {
  const org = await resolveOrg(req);
  const { conversationId } = z.object({ conversationId: z.uuid() }).parse(req.params);
  const { status } = await convo.authorizeCustomer(org.id, conversationId, conversationToken(req));
  const { after } = query(req, z.object({ after: z.coerce.date().optional() }));
  res.json({ data: { status, messages: await convo.listCustomerMessages(org.id, conversationId, after) } });
});

widgetRouter.post("/conversations/:conversationId/close", async (req, res) => {
  const org = await resolveOrg(req);
  const { conversationId } = z.object({ conversationId: z.uuid() }).parse(req.params);
  await convo.authorizeCustomer(org.id, conversationId, conversationToken(req));
  await convo.closeByCustomer(org.id, conversationId);
  res.status(204).end();
});
