import cors from "cors";
import express, { Router, type ErrorRequestHandler, type Express } from "express";
import helmet from "helmet";
import path from "node:path";
import { env, isProduction } from "./config/env";
import { authenticate, requireFeature, requireOrganization } from "./core/auth/middleware";
import type { AppModule } from "./core/module";
import { accessLog, requestId } from "./core/requestContext";
import { pool } from "./db/client";
import { publicMediaDir } from "./integrations/storage";
import { HttpError } from "./lib/errors";
import { logger } from "./lib/logger";

/**
 * Builds the Express app from a list of modules. Each module declares its
 * routes (public, platform, tenant) and optional feature gate; mounting order
 * and middleware are decided here, once, for every module.
 */
export const createApp = (modules: AppModule[]): Express => {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  app.use(requestId, accessLog);
  app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
  // The chat widget runs on customers' own websites, so its API accepts any origin (each
  // organization's allowedOrigins list is enforced in the widget routes). Everything else
  // is limited to the configured dashboard origins.
  const allowedHeaders = ["Content-Type", "Authorization", "Token", "X-Organization-Id", "X-Conversation-Token"];
  app.use(
    cors((req, cb) => {
      const widget = req.url?.startsWith("/api/widget/");
      const origin = widget || env.CORS_ORIGINS.includes("*") ? true : env.CORS_ORIGINS;
      cb(null, { origin, allowedHeaders, credentials: false });
    })
  );
  // Keep the raw body: payment and telephony webhooks verify signatures over it.
  app.use(
    express.json({
      limit: "1mb",
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: Buffer }).rawBody = buf;
      },
    })
  );
  app.use(express.urlencoded({ extended: false, limit: "1mb" }));

  // Liveness: the process is up. Readiness: it can serve traffic (database reachable).
  app.get("/health/live", (_req, res) => {
    res.json({ status: "ok" });
  });
  const ready = async (_req: express.Request, res: express.Response) => {
    try {
      await pool.query("select 1");
      res.json({ status: "ok" });
    } catch {
      res.status(503).json({ status: "unavailable" });
    }
  };
  app.get("/health/ready", ready);
  app.get("/health", ready);
  // Embeddable chat widget script, and public catalog media (never private documents).
  app.use("/widget", express.static(path.resolve("public"), { maxAge: "1h" }));
  app.use("/media", express.static(publicMediaDir(), { maxAge: "7d", index: false, dotfiles: "deny" }));

  const api = Router();

  for (const m of modules) for (const r of m.publicRoutes ?? []) api.use(r.path, r.router);

  for (const m of modules) {
    if (m.platformRoutes) api.use(m.platformRoutes.path, authenticate, m.platformRoutes.router);
  }

  for (const m of modules) {
    if (!m.tenantRoutes) continue;
    const guards = [authenticate, requireOrganization, ...(m.feature ? [requireFeature(m.feature)] : [])];
    api.use(m.tenantRoutes.path, ...guards, m.tenantRoutes.router);
  }

  app.use("/api", api);

  app.use((_req, res) => {
    res.status(404).json({ error: { code: "not_found", message: "Route not found" } });
  });

  const errorHandler: ErrorRequestHandler = (err, req, res, _next) => {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details, requestId: req.id } });
      return;
    }
    // Malformed JSON body from express.json().
    if ((err as { type?: string }).type === "entity.parse.failed") {
      res.status(400).json({ error: { code: "bad_request", message: "Malformed JSON body" } });
      return;
    }
    if ((err as { type?: string }).type === "entity.too.large") {
      res.status(413).json({ error: { code: "payload_too_large", message: "Request body too large" } });
      return;
    }
    logger.error("Unhandled error", { err, requestId: req.id, method: req.method, path: req.path });
    res.status(500).json({
      error: {
        code: "internal_error",
        message: isProduction ? "Something went wrong" : String(err?.message ?? err),
        requestId: req.id,
      },
    });
  };
  app.use(errorHandler);

  return app;
};
