import { env } from "../../../config/env";
import { httpJson } from "../../../integrations/http";
import { safeEqual } from "../../../lib/crypto";
import { headerValue, WebhookAuthError, type PaymentProvider } from "./types";

/** Flutterwave Standard: https://developer.flutterwave.com/docs/flutterwave-standard-1 */
const BASE = "https://api.flutterwave.com/v3";
const auth = () => ({ Authorization: `Bearer ${env.FLUTTERWAVE_SECRET_KEY}` });

// Flutterwave amounts are in major units (e.g. 75000.00 NGN).
const toMajor = (minor: number) => Math.round(minor) / 100;
const toMinor = (major: number) => Math.round(major * 100);

export const flutterwaveProvider: PaymentProvider = {
  key: "flutterwave",
  label: "Flutterwave (cards, bank transfer, mobile money)",
  currencies: ["NGN", "GHS", "KES", "ZAR", "UGX", "TZS", "RWF", "XAF", "XOF", "USD", "EUR", "GBP"],
  isConfigured: () => Boolean(env.FLUTTERWAVE_SECRET_KEY && env.FLUTTERWAVE_WEBHOOK_HASH),

  async createCheckout(req) {
    const res = await httpJson<{ status: string; data: { link: string } }>(`${BASE}/payments`, {
      headers: auth(),
      json: {
        tx_ref: req.reference,
        amount: toMajor(req.amountMinor),
        currency: req.currency,
        redirect_url: req.returnUrl,
        customer: { email: req.customerEmail },
        customizations: { title: req.description },
        meta: req.metadata,
      },
    });
    return { checkoutUrl: res.data.link };
  },

  async verifyPayment({ reference }) {
    const res = await httpJson<{
      status: string;
      data: { id: number; status: string; amount: number; currency: string; processor_response?: string };
    }>(`${BASE}/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`, { method: "GET", headers: auth() });
    const s = res.data.status;
    return {
      status: s === "successful" ? "succeeded" : s === "failed" ? "failed" : "pending",
      amountMinor: toMinor(res.data.amount),
      currency: res.data.currency,
      providerReference: String(res.data.id),
      failureReason: s === "successful" ? undefined : res.data.processor_response,
      raw: res.data,
    };
  },

  async parseWebhook({ headers, rawBody }) {
    // Flutterwave sends the dashboard "secret hash" back verbatim in verif-hash.
    const hash = headerValue(headers, "verif-hash");
    if (!hash || !env.FLUTTERWAVE_WEBHOOK_HASH || !safeEqual(hash, env.FLUTTERWAVE_WEBHOOK_HASH)) throw new WebhookAuthError();
    const event = JSON.parse(rawBody.toString("utf8")) as { event?: string; data?: { tx_ref?: string; id?: number } };
    if (!event.data?.tx_ref) return null;
    return { reference: event.data.tx_ref, providerReference: event.data.id ? String(event.data.id) : undefined };
  },
};
