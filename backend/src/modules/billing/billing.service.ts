import { and, desc, eq } from "drizzle-orm";
import { env } from "../../config/env";
import { withSystem, withTenant } from "../../db/tenant";
import { randomToken } from "../../lib/crypto";
import { badRequest, notFound, serviceUnavailable } from "../../lib/errors";
import { logger } from "../../lib/logger";
import { organizations } from "../organizations/organizations.schema";
import { payments, subscriptions, type Payment, type PaymentProviderKey } from "./billing.schema";
import { addInterval, PLAN_KEYS, PLANS, priceFor, type BillingInterval, type PlanKey } from "./plans";
import { PROVIDERS, availableProviders } from "./providers";
import type { VerifiedPayment } from "./providers/types";

const apiBase = () => env.PUBLIC_BASE_URL.replace(/\/$/, "");
const appBillingUrl = (status: string) => `${env.APP_BASE_URL.replace(/\/$/, "")}/app/billing?status=${status}`;

/** Plans with prices in every currency at least one configured provider can charge. */
export const catalog = () => {
  const providers = availableProviders();
  return {
    providers: providers.map((p) => ({ key: p.key, label: p.label, currencies: p.currencies })),
    plans: PLAN_KEYS.map((k) => ({
      key: k,
      name: PLANS[k].name,
      description: PLANS[k].description,
      prices: Object.entries(PLANS[k].monthlyPrice)
        .filter(([currency]) => providers.some((p) => p.currencies.includes(currency)))
        .map(([currency, monthly]) => ({ currency, monthlyMinor: monthly!, yearlyMinor: monthly! * 10 })),
    })),
  };
};

export const getSubscription = (orgId: string) =>
  withTenant(orgId, async (tx) => {
    const [sub] = await tx.select().from(subscriptions).where(eq(subscriptions.organizationId, orgId));
    const recent = await tx
      .select({
        id: payments.id,
        provider: payments.provider,
        plan: payments.plan,
        interval: payments.interval,
        amountMinor: payments.amountMinor,
        currency: payments.currency,
        status: payments.status,
        paidAt: payments.paidAt,
        createdAt: payments.createdAt,
      })
      .from(payments)
      .where(eq(payments.organizationId, orgId))
      .orderBy(desc(payments.createdAt))
      .limit(50);
    return { subscription: sub ?? null, payments: recent };
  });

export interface CheckoutInput {
  plan: PlanKey;
  interval: BillingInterval;
  currency: string;
  provider: PaymentProviderKey;
  customerEmail: string;
}

/** Starts a checkout with the provider the organization chose. */
export const startCheckout = async (orgId: string, input: CheckoutInput) => {
  const provider = PROVIDERS[input.provider];
  if (!provider.isConfigured()) throw serviceUnavailable(`${provider.label} is not available`);
  if (!provider.currencies.includes(input.currency)) {
    throw badRequest(`${provider.label} does not support ${input.currency}`);
  }
  const amountMinor = priceFor(input.plan, input.interval, input.currency);
  if (amountMinor === undefined) throw badRequest(`The ${PLANS[input.plan].name} plan is not priced in ${input.currency}`);

  const reference = `sub_${randomToken(12).replace(/[^A-Za-z0-9]/g, "")}`;
  // Record the attempt before calling the provider so a webhook can never arrive for an unknown reference.
  await withTenant(orgId, (tx) =>
    tx.insert(payments).values({
      organizationId: orgId,
      provider: input.provider,
      reference,
      plan: input.plan,
      interval: input.interval,
      amountMinor,
      currency: input.currency,
      customerEmail: input.customerEmail,
    })
  );

  try {
    const session = await provider.createCheckout({
      reference,
      amountMinor,
      currency: input.currency,
      customerEmail: input.customerEmail,
      description: `${PLANS[input.plan].name} plan (${input.interval === "year" ? "yearly" : "monthly"})`,
      returnUrl: `${apiBase()}/api/billing/return/${reference}`,
      cancelUrl: appBillingUrl("cancelled"),
      metadata: { organizationId: orgId, plan: input.plan, interval: input.interval },
    });
    await withTenant(orgId, (tx) =>
      tx
        .update(payments)
        .set({ checkoutUrl: session.checkoutUrl, providerReference: session.providerReference })
        .where(and(eq(payments.organizationId, orgId), eq(payments.reference, reference)))
    );
    return { reference, checkoutUrl: session.checkoutUrl };
  } catch (err) {
    await withTenant(orgId, (tx) =>
      tx
        .update(payments)
        .set({ status: "failed", failureReason: `Checkout could not be created: ${(err as Error).message}` })
        .where(and(eq(payments.organizationId, orgId), eq(payments.reference, reference)))
    );
    logger.error("Checkout creation failed", { err, provider: input.provider });
    throw serviceUnavailable(`${provider.label} is temporarily unavailable. Try again or choose another provider.`);
  }
};

export const findPayment = (reference: string) =>
  withSystem(async (tx) => {
    const [p] = await tx.select().from(payments).where(eq(payments.reference, reference));
    return p;
  });

/**
 * Asks the provider for the payment's real status and applies it. Safe to
 * call any number of times from webhooks, return redirects or a reconciler:
 * a payment is applied to the subscription exactly once.
 */
export const reconcilePayment = async (reference: string): Promise<Payment["status"]> => {
  const payment = await findPayment(reference);
  if (!payment) throw notFound("Payment");
  if (payment.status === "succeeded") return "succeeded";

  let verified: VerifiedPayment;
  try {
    verified = await PROVIDERS[payment.provider].verifyPayment(payment);
  } catch (err) {
    logger.warn("Payment verification failed", { err, reference });
    return payment.status;
  }

  // Never accept a payment for less, or in another currency, than what we charged.
  if (
    verified.status === "succeeded" &&
    (verified.amountMinor !== payment.amountMinor || (verified.currency && verified.currency !== payment.currency))
  ) {
    logger.error("Payment amount/currency mismatch", {
      reference,
      expected: { amount: payment.amountMinor, currency: payment.currency },
      got: { amount: verified.amountMinor, currency: verified.currency },
    });
    verified = { ...verified, status: "failed", failureReason: "Amount or currency mismatch" };
  }
  if (verified.status === "pending") return "pending";

  return withSystem(async (tx) => {
    const [locked] = await tx.select().from(payments).where(eq(payments.id, payment.id)).for("update");
    if (!locked || locked.status !== "pending") return locked?.status ?? "failed";

    if (verified.status === "failed") {
      await tx
        .update(payments)
        .set({ status: "failed", failureReason: verified.failureReason ?? "Declined", providerResponse: verified.raw })
        .where(eq(payments.id, payment.id));
      return "failed";
    }

    const now = new Date();
    await tx
      .update(payments)
      .set({
        status: "succeeded",
        paidAt: now,
        providerReference: verified.providerReference ?? locked.providerReference,
        providerResponse: verified.raw,
      })
      .where(eq(payments.id, payment.id));

    const [sub] = await tx
      .select()
      .from(subscriptions)
      .where(eq(subscriptions.organizationId, payment.organizationId))
      .for("update");
    // Paying early extends the current period instead of losing the remaining days.
    const periodStart = sub?.currentPeriodEnd && sub.currentPeriodEnd > now ? sub.currentPeriodEnd : now;
    const values = {
      plan: payment.plan,
      status: "active" as const,
      provider: payment.provider,
      currency: payment.currency,
      currentPeriodEnd: addInterval(periodStart, payment.interval),
    };
    await tx
      .insert(subscriptions)
      .values({ organizationId: payment.organizationId, ...values })
      .onConflictDoUpdate({ target: subscriptions.organizationId, set: values });
    await tx.update(organizations).set({ plan: payment.plan }).where(eq(organizations.id, payment.organizationId));
    logger.info("Subscription payment applied", {
      organizationId: payment.organizationId,
      reference,
      provider: payment.provider,
    });
    return "succeeded";
  });
};

export const billingReturnRedirect = (status: Payment["status"]) =>
  appBillingUrl(status === "succeeded" ? "success" : status === "pending" ? "processing" : "failed");
