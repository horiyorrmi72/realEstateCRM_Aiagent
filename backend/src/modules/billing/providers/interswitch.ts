import crypto from "node:crypto";
import { env } from "../../../config/env";
import { httpJson } from "../../../integrations/http";
import { safeEqual } from "../../../lib/crypto";
import { headerValue, WebhookAuthError, type PaymentProvider } from "./types";

/**
 * Interswitch Web Checkout (Quickteller Business / Webpay).
 *
 * Interswitch checkout is started by POSTing an HTML form, not by redirecting
 * to a URL, so createCheckout returns a URL on this API that renders a
 * self-submitting form (see billing.public.routes.ts, GET /billing/interswitch/pay/:reference).
 * Verification uses the server-to-server gettransaction.json endpoint.
 *
 * Endpoints differ between test and live; confirm them against your
 * Interswitch merchant documentation before going live.
 */
const HOSTS = {
  test: { pay: "https://newwebpay.qa.interswitchng.com/collections/w/pay", api: "https://qa.interswitchng.com" },
  live: { pay: "https://newwebpay.interswitchng.com/collections/w/pay", api: "https://webpay.interswitchng.com" },
} as const;

/** ISO 4217 numeric codes Interswitch expects. */
const NUMERIC_CURRENCY: Record<string, string> = { NGN: "566", USD: "840" };

export const interswitchHosts = () => HOSTS[env.INTERSWITCH_MODE];

export interface InterswitchFormFields {
  merchant_code: string;
  pay_item_id: string;
  txn_ref: string;
  amount: string;
  currency: string;
  site_redirect_url: string;
  cust_email: string;
  pay_item_name: string;
}

export const interswitchFormFields = (p: {
  reference: string;
  amountMinor: number;
  currency: string;
  returnUrl: string;
  customerEmail: string;
  description: string;
}): InterswitchFormFields => ({
  merchant_code: env.INTERSWITCH_MERCHANT_CODE ?? "",
  pay_item_id: env.INTERSWITCH_PAY_ITEM_ID ?? "",
  txn_ref: p.reference,
  amount: String(p.amountMinor),
  currency: NUMERIC_CURRENCY[p.currency] ?? "566",
  site_redirect_url: p.returnUrl,
  cust_email: p.customerEmail,
  pay_item_name: p.description,
});

export const interswitchProvider: PaymentProvider = {
  key: "interswitch",
  label: "Interswitch (Verve, cards, bank transfer)",
  currencies: ["NGN", "USD"],
  isConfigured: () => Boolean(env.INTERSWITCH_MERCHANT_CODE && env.INTERSWITCH_PAY_ITEM_ID),

  async createCheckout(req) {
    // The billing service stores the payment first; this URL renders the form for it.
    const base = env.PUBLIC_BASE_URL.replace(/\/$/, "");
    return { checkoutUrl: `${base}/api/billing/interswitch/pay/${encodeURIComponent(req.reference)}` };
  },

  async verifyPayment({ reference, amountMinor }) {
    // Interswitch requires the expected amount alongside the reference.
    const url = `${interswitchHosts().api}/collections/api/v1/gettransaction.json?merchantcode=${encodeURIComponent(
      env.INTERSWITCH_MERCHANT_CODE ?? ""
    )}&transactionreference=${encodeURIComponent(reference)}&amount=${amountMinor}`;
    const res = await httpJson<{ ResponseCode: string; ResponseDescription?: string; Amount: number; PaymentReference?: string }>(
      url,
      {
        method: "GET",
      }
    );
    const pending = ["09", "10", "11", "Z0", "Z1"].includes(res.ResponseCode);
    return {
      status: res.ResponseCode === "00" ? "succeeded" : pending ? "pending" : "failed",
      amountMinor: res.Amount,
      // Interswitch settles in the merchant's configured currency; the amount check still applies.
      currency: undefined,
      providerReference: res.PaymentReference,
      failureReason: res.ResponseCode === "00" ? undefined : res.ResponseDescription,
      raw: res,
    };
  },

  async parseWebhook({ headers, rawBody }) {
    const signature = headerValue(headers, "x-interswitch-signature");
    if (!signature || !env.INTERSWITCH_WEBHOOK_SECRET) throw new WebhookAuthError();
    const expected = crypto.createHmac("sha512", env.INTERSWITCH_WEBHOOK_SECRET).update(rawBody).digest("hex");
    if (!safeEqual(signature.toLowerCase(), expected)) throw new WebhookAuthError();
    const event = JSON.parse(rawBody.toString("utf8")) as { data?: { merchantReference?: string; txnRef?: string } };
    const reference = event.data?.merchantReference ?? event.data?.txnRef;
    return reference ? { reference } : null;
  },
};
