import { env } from "./config/env";
import { createApp } from "./app";
import { assertRlsEnforced, pool } from "./db/client";
import { logger } from "./lib/logger";
import { modules } from "./modules";

const main = async () => {
  await pool.query("select 1");
  await assertRlsEnforced();

  const app = createApp(modules);
  const server = app.listen(env.PORT, () => logger.info("API listening", { port: env.PORT, env: env.NODE_ENV }));

  const workers = modules.flatMap((m) => m.workers ?? []);
  for (const w of workers) w.start();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("Shutting down", { signal });
    const force = setTimeout(() => process.exit(1), 25_000);
    force.unref();
    server.close();
    await Promise.allSettled(workers.map((w) => w.stop()));
    await pool.end();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("unhandledRejection", (err) => logger.error("Unhandled rejection", { err }));
};

main().catch((err) => {
  logger.error("Failed to start", { err });
  process.exit(1);
});
