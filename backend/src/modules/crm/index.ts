import type { AppModule } from "../../core/module";
import { callLogsApi, emailLogsApi, meetingsRouter, tasksApi, textMessagesApi } from "./activities/activities.routes";
import { catalogRouter } from "./catalog/catalog.routes";
import { contactsRouter } from "./contacts/contacts.routes";
import { documentsRouter } from "./documents/documents.routes";
import { leadsRouter } from "./leads/leads.routes";
import { reportingRouter } from "./reporting/reporting.routes";

/**
 * CRM core, available to every organization regardless of which AI features
 * it has enabled. Each entity is its own module with its own path.
 */
export const crmModules: AppModule[] = [
  { name: "contacts", tenantRoutes: { path: "/contacts", router: contactsRouter } },
  { name: "leads", tenantRoutes: { path: "/leads", router: leadsRouter } },
  { name: "tasks", tenantRoutes: { path: "/tasks", router: tasksApi.router } },
  { name: "meetings", tenantRoutes: { path: "/meetings", router: meetingsRouter } },
  { name: "emailLogs", tenantRoutes: { path: "/emails", router: emailLogsApi.router } },
  { name: "textMessages", tenantRoutes: { path: "/text-messages", router: textMessagesApi.router } },
  { name: "callLogs", tenantRoutes: { path: "/calls", router: callLogsApi.router } },
  { name: "documents", tenantRoutes: { path: "/documents", router: documentsRouter } },
  { name: "catalog", tenantRoutes: { path: "/catalog", router: catalogRouter } },
  { name: "reporting", tenantRoutes: { path: "/reporting", router: reportingRouter } },
];

export { leadsService } from "./leads/leads.routes";
