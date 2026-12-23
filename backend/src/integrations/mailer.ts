import nodemailer, { type Transporter } from "nodemailer";
import { env } from "../config/env";
import { logger } from "../lib/logger";

/** Outbound email (escalation notifications, invitations). */
let transporter: Transporter | undefined;

export const isMailerConfigured = () => Boolean(env.SMTP_HOST && env.SMTP_FROM);

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  replyTo?: string;
}

export const sendMail = async (message: MailMessage): Promise<void> => {
  if (!isMailerConfigured()) throw new Error("SMTP is not configured (SMTP_HOST, SMTP_FROM)");
  transporter ??= nodemailer.createTransport({
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_PORT === 465,
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASSWORD } : undefined,
  });
  const info = await transporter.sendMail({ from: env.SMTP_FROM, ...message });
  logger.info("Email sent", { messageId: info.messageId });
};
