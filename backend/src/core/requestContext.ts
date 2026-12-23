import { randomUUID } from "node:crypto";
import type { RequestHandler } from "express";
import { logger } from "../lib/logger";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      id: string;
    }
  }
}

const VALID_ID = /^[A-Za-z0-9._-]{8,128}$/;

/**
 * Correlation id per request: taken from X-Request-Id when a trusted proxy
 * sets one, otherwise generated. Returned in the response header, included
 * in error bodies and in every access-log line.
 */
export const requestId: RequestHandler = (req, res, next) => {
  const incoming = req.headers["x-request-id"];
  req.id = typeof incoming === "string" && VALID_ID.test(incoming) ? incoming : randomUUID();
  res.setHeader("X-Request-Id", req.id);
  next();
};

/** One structured line per request, after the response is sent. Health probes are skipped. */
export const accessLog: RequestHandler = (req, res, next) => {
  if (req.path.startsWith("/health")) return next();
  const started = process.hrtime.bigint();
  res.on("finish", () => {
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    const fields = {
      requestId: req.id,
      method: req.method,
      // Path only: query strings and webhook path secrets must not reach logs.
      path: req.baseUrl + (req.route?.path ?? req.path).replace(/\/webhooks\/([^/]+)\/[^/]+/, "/webhooks/$1/***"),
      status: res.statusCode,
      durationMs: Math.round(ms),
      userId: req.auth?.userId,
      organizationId: req.auth?.organization?.id,
    };
    if (res.statusCode >= 500) logger.error("request", fields);
    else if (res.statusCode >= 400) logger.warn("request", fields);
    else logger.info("request", fields);
  });
  next();
};
