import jwt, { type SignOptions } from "jsonwebtoken";
import { z } from "zod";
import { env } from "../../config/env";
import { unauthorized } from "../../lib/errors";

/**
 * Access tokens carry only identifiers. Role, organization membership and
 * account status are re-read from the database on every request, so
 * deactivating a user or suspending an organization takes effect immediately.
 */
const claimsSchema = z.object({ sub: z.uuid(), typ: z.literal("access") });

export const signAccessToken = (userId: string): string =>
  jwt.sign({ typ: "access" }, env.JWT_SECRET, {
    subject: userId,
    expiresIn: env.JWT_EXPIRES_IN as SignOptions["expiresIn"],
    algorithm: "HS256",
  });

export const verifyAccessToken = (token: string): { userId: string } => {
  try {
    const decoded = jwt.verify(token, env.JWT_SECRET, { algorithms: ["HS256"] });
    const claims = claimsSchema.parse(decoded);
    return { userId: claims.sub };
  } catch {
    throw unauthorized("Invalid or expired token");
  }
};
