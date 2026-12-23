import crypto from "node:crypto";
import { env } from "../config/env";

/**
 * Per-tenant secrets (third-party API keys, webhook keys) are encrypted at
 * rest with AES-256-GCM. Format: "enc:v1:<iv>:<tag>:<ciphertext>" (base64).
 */
const PREFIX = "enc:v1:";

let cachedKey: Buffer | undefined;
const key = (): Buffer => {
  if (cachedKey) return cachedKey;
  const raw = env.ENCRYPTION_KEY;
  const buf = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (buf.length !== 32) throw new Error("ENCRYPTION_KEY must decode to exactly 32 bytes");
  cachedKey = buf;
  return buf;
};

export const encryptSecret = (plain: string): string => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `${PREFIX}${iv.toString("base64")}:${cipher.getAuthTag().toString("base64")}:${data.toString("base64")}`;
};

export const decryptSecret = (stored: string): string => {
  if (!stored.startsWith(PREFIX)) throw new Error("Value is not an encrypted secret");
  const [iv, tag, data] = stored
    .slice(PREFIX.length)
    .split(":")
    .map((p) => Buffer.from(p, "base64"));
  if (!iv || !tag || !data) throw new Error("Malformed encrypted secret");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
};

export const randomToken = (bytes = 24): string => crypto.randomBytes(bytes).toString("base64url");

export const sha256 = (value: string): string => crypto.createHash("sha256").update(value).digest("hex");

export const safeEqual = (a: string, b: string): boolean => {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
};
