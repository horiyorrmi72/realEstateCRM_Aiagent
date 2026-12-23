import crypto from "node:crypto";
import { env } from "../../../config/env";
import { httpJson } from "../../../integrations/http";
import { safeEqual } from "../../../lib/crypto";
import { headerValue, WebhookAuthError, type PaymentProvider } from "./types";

/** Paystack: https://paystack.com/docs/api/transaction */
const BASE = "https://api.paystack.co";
const auth = () => ({ Authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}` });

interface PaystackEnvelope<T> {
  status: boolean;
  message: string;
  data: T;
}

export const paystackProvider: PaymentProvider = {
  key: "paystack",
  label: "Paystack (cards, bank transfer, USSD)",
  currencies: ["NGN", "GHS", "ZAR", "KES", "USD"],
  isConfigured: () => Boolean(env.PAYSTACK_SECRET_KEY),

  async createCheckout(req) {
    const res = await httpJson<PaystackEnvelope<{ authorization_url: string; reference: string }>>(
      `${BASE}/transaction/initialize`,
      {
        headers: auth(),
        json: {
          email: req.customerEmail,
          amount: req.amountMinor, // kobo / pesewas / cents
          currency: req.currency,
          reference: req.reference,
          callback_url: req.returnUrl,
          metadata: { ...req.metadata, cancel_action: req.cancelUrl },
        },
      }
    );
    return { checkoutUrl: res.data.authorization_url, providerReference: res.data.reference };
  },

  async verifyPayment({ reference }) {
    const res = await httpJson<
      PaystackEnvelope<{ status: string; amount: number; currency: string; id: number; gateway_response?: string }>
    >(`${BASE}/transaction/verify/${encodeURIComponent(reference)}`, { method: "GET", headers: auth() });
    const s = res.data.status;
    return {
      status: s === "success" ? "succeeded" : s === "failed" || s === "abandoned" || s === "reversed" ? "failed" : "pending",
      amountMinor: res.data.amount,
      currency: res.data.currency,
      providerReference: String(res.data.id),
      failureReason: s === "success" ? undefined : res.data.gateway_response,
      raw: res.data,
    };
  },

  async parseWebhook({ headers, rawBody }) {
    // x-paystack-signature = HMAC-SHA512(raw body, secret key)
    const signature = headerValue(headers, "x-paystack-signature");
    if (!signature || !env.PAYSTACK_SECRET_KEY) throw new WebhookAuthError();
    const expected = crypto.createHmac("sha512", env.PAYSTACK_SECRET_KEY).update(rawBody).digest("hex");
    if (!safeEqual(signature, expected)) throw new WebhookAuthError();
    const event = JSON.parse(rawBody.toString("utf8")) as { event: string; data?: { reference?: string } };
    if (!event.event.startsWith("charge.") || !event.data?.reference) return null;
    return { reference: event.data.reference };
  },
};
