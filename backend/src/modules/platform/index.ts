import type { AppModule } from "../../core/module";
import { platformRouter } from "./platform.routes";

/** Platform operator console (super admins only). */
export const platformModule: AppModule = {
  name: "platform",
  platformRoutes: { path: "/platform", router: platformRouter },
};
