import type { AppModule } from "../core/module";
import { billingModule } from "./billing";
import { crmModules } from "./crm";
import { customerServiceModule } from "./customerService";
import { identityModule, rolesModule } from "./identity";
import { leadQualifierModule } from "./leadQualifier";
import { organizationsModule } from "./organizations";
import { platformModule } from "./platform";

/**
 * The application's module registry. To add a module, implement AppModule in
 * its own folder and list it here. Feature modules (leadQualifier,
 * customerService) declare `feature`, so organizations that have not opted
 * in get 403 on all of their tenant routes.
 */
export const modules: AppModule[] = [
  identityModule,
  rolesModule,
  organizationsModule,
  platformModule,
  ...crmModules,
  customerServiceModule,
  leadQualifierModule,
  billingModule,
];
