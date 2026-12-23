import { bigint, index, jsonb, pgEnum, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { primaryId, timestamps } from "../../db/columns";
import { organizationId, tenantPolicies } from "../../db/tenantColumns";

const tz = () => timestamp({ withTimezone: true, mode: "date" });

export const paymentProvider = pgEnum("payment_provider", ["stripe", "paystack", "flutterwave", "interswitch"]);
export type PaymentProviderKey = (typeof paymentProvider.enumValues)[number];

export const paymentStatus = pgEnum("payment_status", ["pending", "succeeded", "failed"]);
export const billingInterval = pgEnum("billing_interval", ["month", "year"]);
export const subscriptionStatus = pgEnum("subscription_status", ["trialing", "active", "past_due", "canceled"]);

/** One row per organization: what it pays for and until when. */
export const subscriptions = pgTable(
  "subscriptions",
  {
    id: primaryId(),
    organizationId: organizationId(),
    plan: text().notNull(),
    status: subscriptionStatus().notNull().default("trialing"),
    /** Provider the organization last paid with (its preferred provider). */
    provider: paymentProvider(),
    currency: text(),
    currentPeriodEnd: tz(),
    ...timestamps(),
  },
  (t) => [uniqueIndex().on(t.organizationId), ...tenantPolicies()]
);

/** Every checkout attempt, whatever the provider. */
export const payments = pgTable(
  "payments",
  {
    id: primaryId(),
    organizationId: organizationId(),
    provider: paymentProvider().notNull(),
    /** Our reference, sent to the provider (tx_ref / reference / client_reference_id / txn_ref). */
    reference: text().notNull(),
    /** The provider's own id (Stripe session id, Flutterwave transaction id, ...). */
    providerReference: text(),
    plan: text().notNull(),
    interval: billingInterval().notNull(),
    amountMinor: bigint({ mode: "number" }).notNull(),
    currency: text().notNull(),
    customerEmail: text().notNull(),
    status: paymentStatus().notNull().default("pending"),
    checkoutUrl: text(),
    failureReason: text(),
    paidAt: tz(),
    /** Provider's verification response, kept for audits and disputes. */
    providerResponse: jsonb().$type<unknown>(),
    ...timestamps(),
  },
  (t) => [uniqueIndex().on(t.reference), index().on(t.organizationId, t.createdAt), ...tenantPolicies()]
);

export type Payment = typeof payments.$inferSelect;
export type Subscription = typeof subscriptions.$inferSelect;
