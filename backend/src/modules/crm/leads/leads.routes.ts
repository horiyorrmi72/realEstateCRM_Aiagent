import { z } from "zod";
import { tenantOf } from "../../../core/auth/context";
import { crudRouter } from "../../../core/crud";
import { idParam } from "../../../core/http";
import { getTimeline } from "../activities/activities.routes";
import { assigneeRef, customFields, optionalDate, optionalText, optionalUuid, ownerRef } from "../shared";
import { leads } from "./leads.schema";

export const leadSchema = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.email().nullable().optional(),
  phoneNumber: optionalText(30),
  address: optionalText(500),
  source: optionalText(100),
  sourceDetails: optionalText(500),
  campaign: optionalText(200),
  status: z.string().trim().min(1).max(50).default("new"),
  stage: optionalText(50),
  score: z.number().int().min(0).max(100).nullable().optional(),
  nextAction: optionalText(500),
  followUpAt: optionalDate,
  convertedAt: optionalDate,
  notes: optionalText(10000),
  customFields,
  ownerId: optionalUuid,
  assignedToId: optionalUuid,
});

const { router: leadsRouter, service: leadsService } = crudRouter({
  table: leads,
  entity: "Lead",
  createSchema: leadSchema,
  searchColumns: [leads.name, leads.email, leads.phoneNumber],
  filters: { status: leads.status, stage: leads.stage, source: leads.source, assignedToId: leads.assignedToId },
  references: [ownerRef, assigneeRef],
});

leadsRouter.get("/:id/overview", async (req, res) => {
  const { organizationId } = tenantOf(req);
  const id = idParam(req);
  const lead = await leadsService.get(organizationId, id);
  res.json({ data: { lead, ...(await getTimeline(organizationId, { leadId: id })) } });
});

export { leadsRouter, leadsService };
