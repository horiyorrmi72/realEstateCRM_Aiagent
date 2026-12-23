import type { Request, RequestHandler } from "express";
import { tooManyRequests } from "../lib/errors";

/**
 * Fixed-window in-memory rate limiter. Good enough for a single instance;
 * behind multiple instances back it with Redis (same interface).
 * Mainly protects public endpoints (login, chat widget) that cost money (LLM
 * calls) or invite brute force.
 */
interface Options {
  windowMs: number;
  max: number;
  key: (req: Request) => string;
}

export const rateLimit = ({ windowMs, max, key }: Options): RequestHandler => {
  const hits = new Map<string, { count: number; resetAt: number }>();

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
  }, windowMs);
  sweep.unref();

  return (req, res, next) => {
    const now = Date.now();
    const k = key(req);
    let entry = hits.get(k);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(k, entry);
    }
    entry.count += 1;
    res.setHeader("RateLimit-Limit", String(max));
    res.setHeader("RateLimit-Remaining", String(Math.max(0, max - entry.count)));
    if (entry.count > max) {
      res.setHeader("Retry-After", String(Math.ceil((entry.resetAt - now) / 1000)));
      throw tooManyRequests();
    }
    next();
  };
};

export const clientIp = (req: Request): string => req.ip ?? req.socket.remoteAddress ?? "unknown";
