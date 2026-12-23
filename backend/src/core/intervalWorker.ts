import { logger } from "../lib/logger";
import type { BackgroundWorker } from "./module";

/**
 * Runs `tick` every `intervalMs`, never overlapping itself, and waits for the
 * in-flight tick on stop() so shutdown never cuts work in half.
 * Ticks must be safe to run on several instances at once (use row locks /
 * SKIP LOCKED), since every API instance runs its workers.
 */
export const intervalWorker = (name: string, intervalMs: number, tick: () => Promise<void>, enabled = true): BackgroundWorker => {
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let stopped = false;

  const run = async () => {
    if (running || stopped) return;
    running = tick()
      .catch((err) => logger.error("Worker tick failed", { worker: name, err }))
      .finally(() => {
        running = undefined;
      });
    await running;
  };

  return {
    name,
    start() {
      if (!enabled) {
        logger.info("Worker disabled", { worker: name });
        return;
      }
      logger.info("Worker started", { worker: name, intervalMs });
      timer = setInterval(() => void run(), intervalMs);
      timer.unref();
      void run();
    },
    async stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      await running;
    },
  };
};
