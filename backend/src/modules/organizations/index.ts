import type { AppModule } from "../../core/module";
import { organizationsRouter } from "./organizations.routes";

export const organizationsModule: AppModule = {
  name: "organizations",
  tenantRoutes: { path: "/organization", router: organizationsRouter },
};

export * as organizationsService from "./organizations.service";
