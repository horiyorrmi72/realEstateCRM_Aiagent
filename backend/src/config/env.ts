import { z } from "zod";

/**
 * All configuration comes from the environment and is validated once at boot.
 * A missing or malformed value stops the process with a clear message, so
 * misconfiguration never surfaces later as a confusing runtime error.
 */
const optionalString = z
  .string()
  .trim()
  .transform((v) => (v === "" ? undefined : v))
  .optional();

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(5001),
  // Public base URL of this API, used to build webhook URLs and file links.
  PUBLIC_BASE_URL: z.string().url().default("http://localhost:5001"),
  // Frontend (management dashboard) base URL, used for links in notifications.
  APP_BASE_URL: z.string().url().default("http://localhost:3000"),
  CORS_ORIGINS: z
    .string()
    .default("*")
    .transform((v) =>
      v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    ),

  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),

  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  JWT_EXPIRES_IN: z.string().default("7d"),
  // 32-byte key (64 hex chars or base64) used to encrypt per-tenant secrets.
  ENCRYPTION_KEY: z
    .string()
    .trim()
    .refine(
      (v) => (/^[0-9a-fA-F]{64}$/.test(v) ? true : Buffer.from(v, "base64").length === 32),
      "ENCRYPTION_KEY must be 32 bytes: 64 hex characters (openssl rand -hex 32) or 44 base64 characters (openssl rand -base64 32)"
    ),

  UPLOAD_DIR: z.string().default("uploads"),

  // AI
  OPENAI_API_KEY: optionalString,
  OPENAI_MODEL: z.string().default("gpt-4o-mini"),

  // Telephony / messaging (platform defaults; organizations may override numbers)
  TWILIO_ACCOUNT_SID: optionalString,
  TWILIO_AUTH_TOKEN: optionalString,
  RETELL_API_KEY: optionalString,
  DEFAULT_CALL_SERVER_URL: optionalString,

  // Outbound email (escalation notifications)
  SMTP_HOST: optionalString,
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_USER: optionalString,
  SMTP_PASSWORD: optionalString,
  SMTP_FROM: optionalString,

  // Billing: platform accounts used to collect subscription payments from organizations.
  // A provider is offered to organizations only when its credentials are set.
  STRIPE_SECRET_KEY: optionalString,
  STRIPE_WEBHOOK_SECRET: optionalString,
  PAYSTACK_SECRET_KEY: optionalString,
  FLUTTERWAVE_SECRET_KEY: optionalString,
  // The "secret hash" configured in the Flutterwave dashboard; sent back in the verif-hash header.
  FLUTTERWAVE_WEBHOOK_HASH: optionalString,
  INTERSWITCH_MERCHANT_CODE: optionalString,
  INTERSWITCH_PAY_ITEM_ID: optionalString,
  // Secret used to verify Interswitch webhook signatures (X-Interswitch-Signature).
  INTERSWITCH_WEBHOOK_SECRET: optionalString,
  INTERSWITCH_MODE: z.enum(["test", "live"]).default("test"),

  // Background workers
  CALL_SCHEDULER_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
  CALL_SCHEDULER_TICK_SECONDS: z.coerce.number().int().positive().default(30),
});

export type Env = z.infer<typeof envSchema>;

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
  // eslint-disable-next-line no-console
  console.error(`Invalid environment configuration:\n${issues}`);
  process.exit(1);
}

export const env: Env = parsed.data;
export const isProduction = env.NODE_ENV === "production";
