/**
 * Barrel of every module's tables, used by the Drizzle client and drizzle-kit.
 * Each module owns its tables; this file only aggregates them.
 */
export * from "../modules/organizations/organizations.schema";
export * from "../modules/identity/identity.schema";
export * from "../modules/crm/contacts/contacts.schema";
export * from "../modules/crm/leads/leads.schema";
export * from "../modules/crm/activities/activities.schema";
export * from "../modules/crm/documents/documents.schema";
export * from "../modules/crm/catalog/catalog.schema";
export * from "../modules/leadQualifier/leadQualifier.schema";
export * from "../modules/customerService/customerService.schema";
export * from "../modules/billing/billing.schema";
