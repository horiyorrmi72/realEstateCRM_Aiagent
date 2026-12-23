import type { AppModule } from "../../core/module";
import { callScheduler } from "./callScheduler";
import { leadQualifierRouter } from "./leadQualifier.routes";
import { leadQualifierWebhooksRouter } from "./webhooks.routes";

export const leadQualifierModule: AppModule = {
  name: "leadQualifier",
  feature: "leadQualifier",
  tenantRoutes: { path: "/lead-qualifier", router: leadQualifierRouter },
  publicRoutes: [{ path: "/webhooks/:organizationId/:webhookKey/lead-qualifier", router: leadQualifierWebhooksRouter }],
  workers: [callScheduler],
};
