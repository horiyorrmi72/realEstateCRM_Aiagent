import type { Router } from "express";
import type { FeatureKey } from "./features";

/**
 * Contract every feature module implements. The app composes modules from
 * this description alone; modules never mount themselves or reach into each
 * other's routers.
 */
export interface BackgroundWorker {
  name: string;
  start(): void;
  /** Resolve once in-flight work has finished. */
  stop(): Promise<void>;
}

export interface AppModule {
  name: string;
  /**
   * If set, every tenant route of this module requires the organization to
   * have opted into this feature.
   */
  feature?: FeatureKey;
  /** Mounted at /api/<path> behind authentication and tenant resolution. */
  tenantRoutes?: { path: string; router: Router };
  /**
   * Mounted at /api/<path> without the shared authentication; the module
   * authenticates these itself (login, webhooks, the public chat widget).
   */
  publicRoutes?: { path: string; router: Router }[];
  /** Mounted at /api/<path> behind authentication only (no tenant), e.g. platform admin. */
  platformRoutes?: { path: string; router: Router };
  workers?: BackgroundWorker[];
}
