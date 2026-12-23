/**
 * Typed HTTP errors. Services throw these; the error middleware turns them
 * into consistent JSON responses: { error: { code, message, details? } }.
 */
export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const badRequest = (message: string, details?: unknown) => new HttpError(400, "bad_request", message, details);
export const unauthorized = (message = "Authentication required") => new HttpError(401, "unauthorized", message);
export const forbidden = (message = "You do not have access to this resource") => new HttpError(403, "forbidden", message);
export const notFound = (resource = "Resource") => new HttpError(404, "not_found", `${resource} not found`);
export const conflict = (message: string, details?: unknown) => new HttpError(409, "conflict", message, details);
export const tooManyRequests = (message = "Too many requests, slow down") => new HttpError(429, "rate_limited", message);
export const serviceUnavailable = (message: string) => new HttpError(503, "service_unavailable", message);

/** Postgres unique_violation, used to map duplicate inserts to 409s. */
export const isUniqueViolation = (err: unknown): boolean => pgCode(err) === "23505";

const pgCode = (err: unknown): string | undefined => {
  if (!err || typeof err !== "object") return undefined;
  const e = err as { code?: unknown; cause?: unknown };
  if (typeof e.code === "string") return e.code;
  return e.cause ? pgCode(e.cause) : undefined;
};
