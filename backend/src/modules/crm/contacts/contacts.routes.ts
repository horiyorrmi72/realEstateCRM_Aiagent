import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { tenantOf } from "../../../core/auth/context";
import { assertReferencesInTenant, crudRouter } from "../../../core/crud";
import { body, idParam } from "../../../core/http";
import { withTenant } from "../../../db/tenant";
import { getTimeline } from "../activities/activities.routes";
import { catalogItems, contactInterests } from "../catalog/catalog.schema";
import { assigneeRef, customFields, optionalText, optionalUuid } from "../shared";
import { contacts } from "./contacts.schema";

const contactSchema = z.object({
  firstName: z.string().trim().max(100).default(""),
  lastName: z.string().trim().max(100).default(""),
  title: optionalText(100),
  email: z.email().nullable().optional(),
  phoneNumber: optionalText(30),
  mobileNumber: optionalText(30),
  address: optionalText(500),
  preferredContactMethod: optionalText(50),
  source: optionalText(100),
  status: optionalText(50),
  rating: z.number().int().min(0).max(10).nullable().optional(),
  occupation: optionalText(100),
  birthday: z.iso.date().nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(50)).max(50).optional(),
  notes: optionalText(10000),
  customFields,
  assignedToId: optionalUuid,
});

const { router: contactsRouter, service: contactsService } = crudRouter({
  table: contacts,
  entity: "Contact",
  createSchema: contactSchema,
  searchColumns: [contacts.firstName, contacts.lastName, contacts.email, contacts.phoneNumber],
  filters: { status: contacts.status, source: contacts.source, assignedToId: contacts.assignedToId },
  references: [assigneeRef],
});

/** Contact plus its full activity timeline and catalog interests. */
contactsRouter.get("/:id/overview", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const id = idParam(req);
  const contact = await contactsService.get(organizationId, id);
  const [timeline, interests] = await Promise.all([
    getTimeline(organizationId, { contactId: id }),
    withTenant(organizationId, (tx) =>
      tx
        .select({ id: catalogItems.id, name: catalogItems.name, category: catalogItems.category, price: catalogItems.price })
        .from(contactInterests)
        .innerJoin(catalogItems, eq(catalogItems.id, contactInterests.catalogItemId))
        .where(and(eq(contactInterests.organizationId, organizationId), eq(contactInterests.contactId, id)))
    ),
  ]);
  res.json({ data: { contact, interests, ...timeline } });
});

/** Adds catalog items the contact is interested in (idempotent). */
contactsRouter.post("/:id/interests", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const contactId = idParam(req);
  const { catalogItemIds } = body(req, z.object({ catalogItemIds: z.array(z.uuid()).min(1).max(100) }));
  await contactsService.get(organizationId, contactId);
  await withTenant(organizationId, async (tx) => {
    await assertReferencesInTenant(tx, organizationId, { catalogItemIds }, [
      { field: "catalogItemIds", table: catalogItems, label: "Catalog item" },
    ]);
    await tx
      .insert(contactInterests)
      .values(catalogItemIds.map((catalogItemId) => ({ organizationId, contactId, catalogItemId })))
      .onConflictDoNothing();
  });
  res.status(204).end();
});

contactsRouter.delete("/:id/interests", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const contactId = idParam(req);
  const { catalogItemIds } = body(req, z.object({ catalogItemIds: z.array(z.uuid()).min(1).max(100) }));
  await withTenant(organizationId, (tx) =>
    tx
      .delete(contactInterests)
      .where(
        and(
          eq(contactInterests.organizationId, organizationId),
          eq(contactInterests.contactId, contactId),
          inArray(contactInterests.catalogItemId, catalogItemIds)
        )
      )
  );
  res.status(204).end();
});

/** Bulk import (JSON array). Rows are validated individually; invalid rows are reported, not inserted. */
contactsRouter.post("/import", async (req, res) => {
  const { organizationId, userId } = tenantOf(req);
  const { contacts: rows } = body(req, z.object({ contacts: z.array(z.unknown()).min(1).max(5000) }));
  const valid: z.infer<typeof contactSchema>[] = [];
  const errors: { index: number; message: string }[] = [];
  rows.forEach((row, index) => {
    const r = contactSchema.strict().safeParse(row);
    if (r.success) valid.push(r.data);
    else errors.push({ index, message: r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
  });
  const inserted = valid.length
    ? await withTenant(organizationId, (tx) =>
        tx
          .insert(contacts)
          .values(valid.map((v) => ({ ...v, organizationId, createdById: userId, assignedToId: null })))
          .returning({ id: contacts.id })
      )
    : [];
  res.status(201).json({ data: { inserted: inserted.length, errors } });
});

export { contactsRouter, contactsService };
