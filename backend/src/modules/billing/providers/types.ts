import type { PaymentProviderKey } from "../billing.schema";

/**
 * Contract every payment provider adapter implements. The billing service
 * only talks to this interface; adding a provider means adding one adapter
 * file and registering it in providers/index.ts.
 *
 * Security model: a webhook or a customer returning from checkout only
 * *tells us which payment to look at*. Whether it is paid is always decided
 * by verifyPayment(), a server-to-server call to the provider, and the
 * verified amount and currency must match what we charged.
 */
export interface CheckoutRequest {
  reference: string;
  amountMinor: number;
  currency: string;
  customerEmail: string;
  description: string;
  /** Where the provider sends the customer after paying (our return endpoint). */
  returnUrl: string;
  cancelUrl: string;
  metadata: Record<string, string>;
}

export interface CheckoutSession {
  checkoutUrl: string;
  providerReference?: string;
}

export interface PaymentToVerify {
  reference: string;
  providerReference: string | null;
  amountMinor: number;
  currency: string;
}

export interface VerifiedPayment {
  status: "succeeded" | "failed" | "pending";
  amountMinor?: number;
  currency?: string;
  providerReference?: string;
  failureReason?: string;
  raw: unknown;
}

export interface WebhookRequest {
  headers: Record<string, string | string[] | undefined>;
  rawBody: Buffer;
}

export interface PaymentProvider {
  key: PaymentProviderKey;
  label: string;
  /** ISO currency codes this provider can charge in (with the platform's account). */
  currencies: readonly string[];
  isConfigured(): boolean;
  createCheckout(req: CheckoutRequest): Promise<CheckoutSession>;
  /** Server-to-server status check for a payment we created. */
  verifyPayment(payment: PaymentToVerify): Promise<VerifiedPayment>;
  /**
   * Authenticates a webhook (signature / shared secret) and returns our payment
   * reference, or null for events we don't act on. Throws if authentication fails.
   */
  parseWebhook(req: WebhookRequest): Promise<{ reference: string; providerReference?: string } | null>;
}

export class WebhookAuthError extends Error {
  constructor(message = "Webhook signature verification failed") {
    super(message);
    this.name = "WebhookAuthError";
  }
}

export const headerValue = (headers: WebhookRequest["headers"], name: string): string | undefined => {
  const v = headers[name.toLowerCase()];
  return Array.isArray(v) ? v[0] : v;
};
