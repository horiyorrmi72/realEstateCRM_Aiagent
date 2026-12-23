import Stripe from "stripe";
import { env } from "../../../config/env";
import { headerValue, WebhookAuthError, type PaymentProvider } from "./types";

let client: Stripe | undefined;
const stripe = () => {
  if (!env.STRIPE_SECRET_KEY) throw new Error("Stripe is not configured");
  client ??= new Stripe(env.STRIPE_SECRET_KEY);
  return client;
};

export const stripeProvider: PaymentProvider = {
  key: "stripe",
  label: "Stripe (cards, international)",
  currencies: ["USD", "EUR", "GBP", "ZAR", "KES", "GHS", "NGN"],
  isConfigured: () => Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET),

  async createCheckout(req) {
    const session = await stripe().checkout.sessions.create({
      mode: "payment",
      customer_email: req.customerEmail,
      client_reference_id: req.reference,
      metadata: { ...req.metadata, reference: req.reference },
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: req.currency.toLowerCase(),
            unit_amount: req.amountMinor,
            product_data: { name: req.description },
          },
        },
      ],
      success_url: req.returnUrl,
      cancel_url: req.cancelUrl,
    });
    if (!session.url) throw new Error("Stripe did not return a checkout URL");
    return { checkoutUrl: session.url, providerReference: session.id };
  },

  async verifyPayment({ providerReference: sessionId }) {
    if (!sessionId) return { status: "pending", raw: null, failureReason: "Missing Stripe session id" };
    const s = await stripe().checkout.sessions.retrieve(sessionId);
    return {
      status: s.payment_status === "paid" ? "succeeded" : s.status === "expired" ? "failed" : "pending",
      amountMinor: s.amount_total ?? undefined,
      currency: s.currency?.toUpperCase(),
      providerReference: s.id,
      failureReason: s.status === "expired" ? "Checkout session expired" : undefined,
      raw: { id: s.id, status: s.status, payment_status: s.payment_status, amount_total: s.amount_total, currency: s.currency },
    };
  },

  async parseWebhook({ headers, rawBody }) {
    const signature = headerValue(headers, "stripe-signature");
    if (!signature || !env.STRIPE_WEBHOOK_SECRET) throw new WebhookAuthError();
    let event: Stripe.Event;
    try {
      event = stripe().webhooks.constructEvent(rawBody, signature, env.STRIPE_WEBHOOK_SECRET);
    } catch {
      throw new WebhookAuthError();
    }
    if (
      ![
        "checkout.session.completed",
        "checkout.session.async_payment_succeeded",
        "checkout.session.async_payment_failed",
        "checkout.session.expired",
      ].includes(event.type)
    ) {
      return null;
    }
    const session = event.data.object as Stripe.Checkout.Session;
    return session.client_reference_id ? { reference: session.client_reference_id, providerReference: session.id } : null;
  },
};
