import { and, eq, lt, sql } from "drizzle-orm";
import { intervalWorker } from "../../core/intervalWorker";
import type { AppModule } from "../../core/module";
import { withSystem } from "../../db/tenant";
import { logger } from "../../lib/logger";
import { conversations } from "./customerService.schema";
import { customerServiceRouter } from "./customerService.routes";
import { widgetRouter } from "./widget.routes";

const IDLE_HOURS = 24;

/**
 * Conversations the AI was handling that went quiet for a day are closed as
 * resolved by the AI: the customer got what they needed and left. This feeds
 * the AI resolution rate. Cross-tenant by nature, so it runs as system.
 */
const idleConversationCloser = intervalWorker("customer-service:idle-closer", 10 * 60_000, async () => {
  const closed = await withSystem((tx) =>
    tx
      .update(conversations)
      .set({ status: "resolved", resolvedAt: new Date(), resolvedBy: "ai" })
      .where(
        and(
          eq(conversations.status, "ai_active"),
          lt(conversations.lastMessageAt, sql`now() - make_interval(hours => ${IDLE_HOURS})`)
        )
      )
      .returning({ id: conversations.id })
  );
  if (closed.length) logger.info("Closed idle AI conversations", { count: closed.length });
});

export const customerServiceModule: AppModule = {
  name: "customerService",
  feature: "customerService",
  tenantRoutes: { path: "/customer-service", router: customerServiceRouter },
  publicRoutes: [{ path: "/widget/:publicKey", router: widgetRouter }],
  workers: [idleConversationCloser],
};
