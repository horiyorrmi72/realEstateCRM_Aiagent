import { z } from "zod";
import type { TenantReference } from "../../core/crud";
import { users } from "../identity/identity.schema";
import { contacts } from "./contacts/contacts.schema";
import { leads } from "./leads/leads.schema";

/** Validation building blocks shared by CRM entities. */
export const optionalText = (max = 2000) => z.string().trim().max(max).nullable().optional();
export const optionalUuid = z.uuid().nullable().optional();
export const optionalDate = z.coerce.date().nullable().optional();
export const customFields = z.record(z.string().max(60), z.unknown()).optional();

export const contactRef: TenantReference = { field: "contactId", table: contacts, label: "Contact" };
export const leadRef: TenantReference = { field: "leadId", table: leads, label: "Lead" };
export const assigneeRef: TenantReference = { field: "assignedToId", table: users as never, label: "Assigned user" };
export const ownerRef: TenantReference = { field: "ownerId", table: users as never, label: "Owner" };
