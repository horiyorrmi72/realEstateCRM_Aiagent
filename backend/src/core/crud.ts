import { and, asc, count, desc, eq, ilike, inArray, isNull, or, type SQL } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import { Router, type Request } from "express";
import { z } from "zod";
import { withTenant, type Tx } from "../db/tenant";
import { badRequest, notFound } from "../lib/errors";
import { tenantOf } from "./auth/context";
import { body, idListSchema, idParam, likePattern, page, paginationSchema, query } from "./http";

/**
 * Generic tenant-scoped CRUD for simple entities (contacts, leads, tasks, ...).
 *
 * Every query includes `organization_id = <tenant>` explicitly and runs inside
 * withTenant, so RLS applies too. Inputs are validated by the entity's Zod
 * schemas; organizationId / createdById are always set server-side and can
 * never come from the request body.
 */
type TenantTable = PgTable & {
  id: AnyPgColumn;
  organizationId: AnyPgColumn;
  createdAt: AnyPgColumn;
  deletedAt?: AnyPgColumn;
  createdById?: AnyPgColumn;
};

/** A foreign key in the body that must point at a row of the same organization. */
export interface TenantReference {
  field: string;
  table: PgTable & { id: AnyPgColumn; organizationId: AnyPgColumn };
  label: string;
}

export interface CrudConfig<T extends TenantTable> {
  table: T;
  entity: string;
  createSchema: z.ZodObject;
  updateSchema?: z.ZodObject;
  /** Columns matched case-insensitively by ?search= */
  searchColumns?: AnyPgColumn[];
  /** Equality filters exposed as query params: { status: table.status } */
  filters?: Record<string, AnyPgColumn>;
  orderBy?: { column: AnyPgColumn; direction: "asc" | "desc" };
  references?: TenantReference[];
  /** Property set to the acting user on create. Defaults to createdById when the table has it. */
  actorField?: string;
}

export const assertReferencesInTenant = async (
  tx: Tx,
  orgId: string,
  input: Record<string, unknown>,
  references: TenantReference[] = []
) => {
  for (const ref of references) {
    const value = input[ref.field];
    const ids = (Array.isArray(value) ? value : [value]).filter((v): v is string => typeof v === "string");
    if (!ids.length) continue;
    const unique = [...new Set(ids)];
    const found = await tx
      .select({ id: ref.table.id })
      .from(ref.table as PgTable)
      .where(and(eq(ref.table.organizationId, orgId), inArray(ref.table.id, unique)));
    if (found.length !== unique.length) throw badRequest(`${ref.label} not found`);
  }
};

export const crudService = <T extends TenantTable>(cfg: CrudConfig<T>) => {
  const t = cfg.table;
  const table = t as PgTable;
  const scope = (orgId: string, ...conds: (SQL | undefined)[]) =>
    and(eq(t.organizationId, orgId), t.deletedAt ? isNull(t.deletedAt) : undefined, ...conds);

  type Row = T["$inferSelect"];

  return {
    async list(orgId: string, q: Record<string, unknown>) {
      const p = paginationSchema.parse(q);
      const search = typeof q.search === "string" && q.search.trim() ? q.search.trim() : undefined;
      const filterConds = Object.entries(cfg.filters ?? {}).map(([key, col]) => {
        const v = q[key];
        return typeof v === "string" && v ? eq(col, v) : undefined;
      });
      const searchCond =
        search && cfg.searchColumns?.length ? or(...cfg.searchColumns.map((c) => ilike(c, likePattern(search)))) : undefined;
      const where = scope(orgId, searchCond, ...filterConds);
      const order = cfg.orderBy ?? { column: t.createdAt, direction: "desc" as const };
      return withTenant(orgId, async (tx) => {
        const [rows, [total]] = await Promise.all([
          tx
            .select()
            .from(table)
            .where(where)
            .orderBy(order.direction === "asc" ? asc(order.column) : desc(order.column))
            .limit(p.limit)
            .offset(p.offset),
          tx.select({ n: count() }).from(table).where(where),
        ]);
        return page(rows as Row[], total?.n ?? 0, p);
      });
    },

    async get(orgId: string, id: string, tx?: Tx): Promise<Row> {
      const run = async (x: Tx) => {
        const [row] = await x
          .select()
          .from(table)
          .where(scope(orgId, eq(t.id, id)))
          .limit(1);
        if (!row) throw notFound(cfg.entity);
        return row as Row;
      };
      return tx ? run(tx) : withTenant(orgId, run);
    },

    async create(orgId: string, userId: string, input: Record<string, unknown>): Promise<Row> {
      return withTenant(orgId, async (tx) => {
        await assertReferencesInTenant(tx, orgId, input, cfg.references);
        const actorField = cfg.actorField ?? (t.createdById ? "createdById" : undefined);
        const values = { ...input, organizationId: orgId, ...(actorField ? { [actorField]: userId } : {}) };
        const [row] = await tx
          .insert(table)
          .values(values as never)
          .returning();
        return row as Row;
      });
    },

    async update(orgId: string, id: string, patch: Record<string, unknown>): Promise<Row> {
      return withTenant(orgId, async (tx) => {
        await assertReferencesInTenant(tx, orgId, patch, cfg.references);
        if (!Object.keys(patch).length) return this.get(orgId, id, tx);
        const [row] = await tx
          .update(table)
          .set(patch as never)
          .where(scope(orgId, eq(t.id, id)))
          .returning();
        if (!row) throw notFound(cfg.entity);
        return row as Row;
      });
    },

    /** Soft delete when the table has deleted_at, hard delete otherwise. */
    async remove(orgId: string, ids: string[]): Promise<number> {
      return withTenant(orgId, async (tx) => {
        const where = scope(orgId, inArray(t.id, ids));
        const rows = t.deletedAt
          ? await tx
              .update(table)
              .set({ deletedAt: new Date() } as never)
              .where(where)
              .returning({ id: t.id })
          : await tx.delete(table).where(where).returning({ id: t.id });
        return rows.length;
      });
    },
  };
};

export type CrudService<T extends TenantTable> = ReturnType<typeof crudService<T>>;

/** Standard REST routes for a crudService: GET /, GET /:id, POST /, PATCH /:id, DELETE /:id, POST /bulk-delete */
export const crudRouter = <T extends TenantTable>(cfg: CrudConfig<T>, service = crudService(cfg)) => {
  const router = Router();
  const filterSchema = z.object(Object.fromEntries(Object.keys(cfg.filters ?? {}).map((k) => [k, z.string().optional()])));
  const listQuery = paginationSchema.extend({ search: z.string().max(200).optional() }).extend(filterSchema.shape);
  const updateSchema = (cfg.updateSchema ?? cfg.createSchema.partial()).strict();
  const createSchema = cfg.createSchema.strict();

  router.get("/", async (req: Request, res) => {
    const { organizationId } = tenantOf(req);
    res.json(await service.list(organizationId, query(req, listQuery)));
  });
  router.get("/:id", async (req, res) => {
    const { organizationId } = tenantOf(req);
    res.json({ data: await service.get(organizationId, idParam(req)) });
  });
  router.post("/", async (req, res) => {
    const { organizationId, userId } = tenantOf(req);
    res.status(201).json({ data: await service.create(organizationId, userId, body(req, createSchema)) });
  });
  router.patch("/:id", async (req, res) => {
    const { organizationId } = tenantOf(req);
    res.json({ data: await service.update(organizationId, idParam(req), body(req, updateSchema)) });
  });
  router.delete("/:id", async (req, res) => {
    const { organizationId } = tenantOf(req);
    const n = await service.remove(organizationId, [idParam(req)]);
    if (!n) throw notFound(cfg.entity);
    res.status(204).end();
  });
  router.post("/bulk-delete", async (req, res) => {
    const { organizationId } = tenantOf(req);
    const { ids } = body(req, idListSchema);
    res.json({ data: { deleted: await service.remove(organizationId, ids) } });
  });
  return { router, service };
};
