import type { Request } from "express";
import { z } from "zod";
import { badRequest } from "../lib/errors";

/**
 * Request parsing helpers. Every handler validates its inputs through these,
 * so handlers only ever see typed, validated data.
 */
const formatIssues = (error: z.ZodError) => error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));

export const parse = <S extends z.ZodType>(schema: S, data: unknown, label = "request"): z.infer<S> => {
  const result = schema.safeParse(data);
  if (!result.success) throw badRequest(`Invalid ${label}`, formatIssues(result.error));
  return result.data;
};

export const body = <S extends z.ZodType>(req: Request, schema: S): z.infer<S> => parse(schema, req.body ?? {}, "request body");
export const query = <S extends z.ZodType>(req: Request, schema: S): z.infer<S> => parse(schema, req.query, "query parameters");
export const params = <S extends z.ZodType>(req: Request, schema: S): z.infer<S> => parse(schema, req.params, "path parameters");

export const idParams = z.object({ id: z.uuid() });
export const idParam = (req: Request): string => params(req, idParams).id;

/* --------------------------------- Pagination ------------------------------ */

export const paginationSchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
export type Pagination = z.infer<typeof paginationSchema>;

export interface Page<T> {
  data: T[];
  pagination: { total: number; limit: number; offset: number };
}

export const page = <T>(data: T[], total: number, p: Pagination): Page<T> => ({
  data,
  pagination: { total, limit: p.limit, offset: p.offset },
});

/** Common list filters: free-text search and inclusive date range. */
export const searchSchema = z.object({ search: z.string().trim().min(1).max(200).optional() });

/** Accepts ids as JSON array or comma-separated string; used by bulk endpoints. */
export const idListSchema = z.object({ ids: z.array(z.uuid()).min(1).max(500) });

/** Escape LIKE wildcards in user input. */
export const likePattern = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
