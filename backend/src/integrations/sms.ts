import twilio from "twilio";
import { env } from "../config/env";

/** Outbound SMS through the platform's Twilio account; each organization sends from its own number. */
let client: ReturnType<typeof twilio> | undefined;

export const isSmsConfigured = () => Boolean(env.TWILIO_ACCOUNT_SID && env.TWILIO_AUTH_TOKEN);

export const sendSms = async (from: string, to: string, body: string): Promise<{ sid: string }> => {
  if (!isSmsConfigured()) throw new Error("SMS is not configured (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN)");
  client ??= twilio(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN);
  const message = await client.messages.create({ from, to, body });
  return { sid: message.sid };
};
