import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { tenantOf } from "../../core/auth/context";
import { requireRole } from "../../core/auth/middleware";
import { body } from "../../core/http";
import { clientIp, rateLimit } from "../../core/rateLimit";
import { badRequest, notFound } from "../../lib/errors";
import { logger } from "../../lib/logger";
import { paymentProvider } from "./billing.schema";
import * as billing from "./billing.service";
import { PLAN_KEYS, PLANS } from "./plans";
import { availableProviders, PROVIDERS } from "./providers";
import { interswitchFormFields, interswitchHosts } from "./providers/interswitch";
import { WebhookAuthError } from "./providers/types";

/* ------------------------- /api/billing (organization) --------------------- */

export const billingRouter = Router();

billingRouter.get("/catalog", (_req, res) => {
  res.json({ data: billing.catalog() });
});

billingRouter.get("/", requireRole("admin"), async (req, res) => {
  const { organizationId } = tenantOf(req);
  res.json({ data: await billing.getSubscription(organizationId) });
});

billingRouter.post("/checkout", requireRole("admin"), async (req, res) => {
  const { organizationId, email } = tenantOf(req);
  const input = body(
    req,
    z.object({
      plan: z.enum(PLAN_KEYS),
      interval: z.enum(["month", "year"]).default("month"),
      currency: z.string().trim().length(3).toUpperCase(),
      provider: z.enum(paymentProvider.enumValues),
    })
  );
  res.status(201).json({ data: await billing.startCheckout(organizationId, { ...input, customerEmail: email }) });
});

/* --------------------- /api/billing-callbacks (public) --------------------- */

export const billingCallbacksRouter = Router();
const limiter = rateLimit({ windowMs: 60_000, max: 60, key: (req) => `billing-cb:${clientIp(req)}` });
const referenceParam = (req: Request) => {
  const r = z.object({ reference: z.string().regex(/^sub_[A-Za-z0-9]{8,40}$/) }).safeParse(req.params);
  if (!r.success) throw notFound("Payment");
  return r.data.reference;
};

/**
 * Where providers send the customer after checkout. Verifies with the
 * provider (never trusting query parameters) and redirects to the dashboard.
 * Interswitch posts back, the others use GET.
 */
const handleReturn = async (req: Request, res: Response) => {
  const status = await billing.reconcilePayment(referenceParam(req));
  res.redirect(303, billing.billingReturnRedirect(status));
};
billingCallbacksRouter.get("/return/:reference", limiter, handleReturn);
billingCallbacksRouter.post("/return/:reference", limiter, handleReturn);

/** Public plan list for the marketing site's pricing page (server-rendered for SEO). */
billingCallbacksRouter.get("/plans", (_req, res) => {
  res.setHeader("Cache-Control", "public, max-age=300");
  const plans = PLAN_KEYS.map((k) => ({
    key: k,
    name: PLANS[k].name,
    description: PLANS[k].description,
    prices: Object.entries(PLANS[k].monthlyPrice).map(([currency, monthly]) => ({
      currency,
      monthlyMinor: monthly!,
      yearlyMinor: monthly! * 10,
    })),
  }));
  res.json({ data: { plans, providers: availableProviders().map((p) => ({ key: p.key, label: p.label })) } });
});

/** Self-submitting form that starts an Interswitch checkout for a pending payment. */
billingCallbacksRouter.get("/interswitch/pay/:reference", limiter, async (req, res) => {
  const payment = await billing.findPayment(referenceParam(req));
  if (!payment || payment.provider !== "interswitch" || payment.status !== "pending") throw notFound("Payment");
  const fields = interswitchFormFields({
    reference: payment.reference,
    amountMinor: payment.amountMinor,
    currency: payment.currency,
    returnUrl: `${req.protocol}://${req.get("host")}/api/billing/return/${payment.reference}`,
    customerEmail: payment.customerEmail,
    description: `${payment.plan} plan`,
  });
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const inputs = Object.entries(fields)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join("");
  res
    .type("html")
    .setHeader("Content-Security-Policy", "default-src 'none'; form-action https:; script-src 'unsafe-inline'")
    .send(
      `<!doctype html><html><body><p>Redirecting to Interswitch…</p><form id="f" method="post" action="${esc(
        interswitchHosts().pay
      )}">${inputs}<noscript><button type="submit">Continue to payment</button></noscript></form><script>document.getElementById("f").submit()</script></body></html>`
    );
});

/** Provider webhooks: authenticate, then reconcile through the provider's API. */
billingCallbacksRouter.post("/webhooks/:provider", async (req, res) => {
  const parsed = z.enum(paymentProvider.enumValues).safeParse(req.params.provider);
  if (!parsed.success) throw notFound("Webhook");
  const provider = PROVIDERS[parsed.data];
  const rawBody = (req as Request & { rawBody?: Buffer }).rawBody;
  if (!rawBody) throw badRequest("Missing body");
  let ref: { reference: string } | null;
  try {
    ref = await provider.parseWebhook({ headers: req.headers, rawBody });
  } catch (err) {
    if (err instanceof WebhookAuthError) {
      logger.warn("Rejected billing webhook", { provider: provider.key, ip: clientIp(req) });
      res.status(401).json({ error: { code: "unauthorized", message: err.message } });
      return;
    }
    throw err;
  }
  if (ref) {
    const payment = await billing.findPayment(ref.reference);
    if (payment && payment.provider === provider.key) await billing.reconcilePayment(ref.reference);
  }
  // Always 200 for authenticated events so providers stop retrying; state is reconciled from the provider's API.
  res.json({ received: true });
});
