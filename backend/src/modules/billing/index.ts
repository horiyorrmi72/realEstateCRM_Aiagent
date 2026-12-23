import { and, eq, lt } from "drizzle-orm";
import { intervalWorker } from "../../core/intervalWorker";
import type { AppModule } from "../../core/module";
import { withSystem } from "../../db/tenant";
import { logger } from "../../lib/logger";
import { payments, subscriptions } from "./billing.schema";
import { billingCallbacksRouter, billingRouter } from "./billing.routes";
import { reconcilePayment } from "./billing.service";

/**
 * Safety net for missed webhooks and closed browser tabs: re-verifies recent
 * pending payments with their provider, and marks lapsed subscriptions past_due.
 */
const billingReconciler = intervalWorker("billing:reconciler", 5 * 60_000, async () => {
  const pending = await withSystem((tx) =>
    tx
      .select({ reference: payments.reference })
      .from(payments)
      .where(and(eq(payments.status, "pending"), lt(payments.createdAt, new Date(Date.now() - 2 * 60_000))))
      .limit(50)
  );
  for (const p of pending) await reconcilePayment(p.reference).catch((err) => logger.warn("Reconcile failed", { err }));

  // Pending checkouts abandoned for a day will never complete.
  await withSystem((tx) =>
    tx
      .update(payments)
      .set({ status: "failed", failureReason: "Checkout abandoned" })
      .where(and(eq(payments.status, "pending"), lt(payments.createdAt, new Date(Date.now() - 24 * 3_600_000))))
  );
  await withSystem((tx) =>
    tx
      .update(subscriptions)
      .set({ status: "past_due" })
      .where(and(eq(subscriptions.status, "active"), lt(subscriptions.currentPeriodEnd, new Date())))
  );
});

export const billingModule: AppModule = {
  name: "billing",
  tenantRoutes: { path: "/billing", router: billingRouter },
  // Public: provider return redirects and webhooks. Mounted at /api/billing/... before the tenant router.
  publicRoutes: [{ path: "/billing", router: billingCallbacksRouter }],
  workers: [billingReconciler],
};
