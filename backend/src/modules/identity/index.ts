import type { AppModule } from "../../core/module";
import { authRouter, rolesRouter, usersRouter } from "./identity.routes";

/** Accounts, authentication, team members and custom roles. */
export const identityModule: AppModule = {
  name: "identity",
  publicRoutes: [{ path: "/auth", router: authRouter }],
  tenantRoutes: { path: "/users", router: usersRouter },
};

/** Custom roles are mounted as their own module so they get their own path. */
export const rolesModule: AppModule = {
  name: "roles",
  tenantRoutes: { path: "/roles", router: rolesRouter },
};
