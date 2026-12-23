/**
 * Minimal structured (JSON-line) logger. Swap for pino/winston without
 * touching call sites; the interface is the same.
 */
type Level = "debug" | "info" | "warn" | "error";
const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = order[(process.env.LOG_LEVEL as Level) || "info"] ?? order.info;

const serializeError = (err: unknown) =>
  err instanceof Error ? { name: err.name, message: err.message, stack: err.stack } : err;

const write = (level: Level, msg: string, fields?: Record<string, unknown>) => {
  if (order[level] < threshold || process.env.NODE_ENV === "test") return;
  const entry: Record<string, unknown> = { level, time: new Date().toISOString(), msg };
  if (fields) {
    for (const [k, v] of Object.entries(fields)) entry[k] = k === "err" ? serializeError(v) : v;
  }
  const line = JSON.stringify(entry);
  if (level === "error" || level === "warn") process.stderr.write(line + "\n");
  else process.stdout.write(line + "\n");
};

export const logger = {
  debug: (msg: string, fields?: Record<string, unknown>) => write("debug", msg, fields),
  info: (msg: string, fields?: Record<string, unknown>) => write("info", msg, fields),
  warn: (msg: string, fields?: Record<string, unknown>) => write("warn", msg, fields),
  error: (msg: string, fields?: Record<string, unknown>) => write("error", msg, fields),
};
