/**
 * Subscription plans. Prices are in minor units (cents, kobo) per currency;
 * a currency is offered for a plan only if it has a price. Yearly billing is
 * charged as 10 months (two months free).
 */
export const PLAN_KEYS = ["starter", "growth", "scale"] as const;
export type PlanKey = (typeof PLAN_KEYS)[number];
export type BillingInterval = "month" | "year";

export interface Plan {
  key: PlanKey;
  name: string;
  description: string;
  monthlyPrice: Partial<Record<string, number>>;
}

export const PLANS: Record<PlanKey, Plan> = {
  starter: {
    key: "starter",
    name: "Starter",
    description: "One AI feature, up to 5 team members",
    monthlyPrice: { USD: 49_00, NGN: 75_000_00, GHS: 750_00, KES: 6_500_00, ZAR: 900_00 },
  },
  growth: {
    key: "growth",
    name: "Growth",
    description: "Both AI features, up to 25 team members",
    monthlyPrice: { USD: 199_00, NGN: 300_000_00, GHS: 3_000_00, KES: 26_000_00, ZAR: 3_600_00 },
  },
  scale: {
    key: "scale",
    name: "Scale",
    description: "Both AI features, unlimited team members, priority support",
    monthlyPrice: { USD: 599_00, NGN: 900_000_00, GHS: 9_000_00, KES: 78_000_00, ZAR: 11_000_00 },
  },
};

export const priceFor = (plan: PlanKey, interval: BillingInterval, currency: string): number | undefined => {
  const monthly = PLANS[plan].monthlyPrice[currency];
  if (monthly === undefined) return undefined;
  return interval === "year" ? monthly * 10 : monthly;
};

export const addInterval = (from: Date, interval: BillingInterval): Date => {
  const d = new Date(from);
  if (interval === "year") d.setUTCFullYear(d.getUTCFullYear() + 1);
  else d.setUTCMonth(d.getUTCMonth() + 1);
  return d;
};
