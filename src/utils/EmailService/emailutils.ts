import { logger } from '../logger';
// src/utils/EmailService/emailutils.ts
import { EmailClient } from "@azure/communication-email";
import * as dotenv from "dotenv";
import { EmailTemplates } from "./emailtemplates";
import { TokenUtil } from "../token.util";

dotenv.config();

/** Email was attempted without usable ACS settings. Never contains the connection string. */
export class EmailConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmailConfigurationError";
    Object.setPrototypeOf(this, EmailConfigurationError.prototype);
  }
}

export class EmailUtils {
  private static client: EmailClient | null = null;
  private static clientConnectionString: string | null = null;

  // Built on first send rather than at import, so missing or malformed email
  // settings disable email instead of preventing the API from starting.
  private static getClient(): EmailClient {
    const connectionString = process.env.ACS_CONNECTION_STRING?.trim();
    if (!connectionString) {
      throw new EmailConfigurationError("Email delivery is not configured: ACS_CONNECTION_STRING is not set.");
    }
    if (EmailUtils.client && EmailUtils.clientConnectionString === connectionString) {
      return EmailUtils.client;
    }

    try {
      EmailUtils.client = new EmailClient(connectionString);
    } catch {
      // The SDK's message echoes the connection string (a secret), so drop it.
      throw new EmailConfigurationError(
        "Email delivery is misconfigured: ACS_CONNECTION_STRING is not a valid Azure Communication Services connection string."
      );
    }
    EmailUtils.clientConnectionString = connectionString;
    return EmailUtils.client;
  }

  /**
   * Email settings that are unset, named only — never their values. An empty
   * array means email is configured. Used for a startup warning so an
   * unconfigured mailer is visible at boot, instead of only surfacing when the
   * first welcome / reset / reminder email fails. Reads env without building a
   * client, so it never throws.
   */
  static missingConfiguration(env: NodeJS.ProcessEnv = process.env): string[] {
    const missing: string[] = [];
    if (!env.ACS_CONNECTION_STRING?.trim()) missing.push('ACS_CONNECTION_STRING');
    if (!env.SENDER_EMAIL?.trim()) missing.push('SENDER_EMAIL');
    return missing;
  }

  private static getSender(): string {
    const sender = process.env.SENDER_EMAIL?.trim();
    if (!sender) {
      throw new EmailConfigurationError("Email delivery is not configured: SENDER_EMAIL is not set.");
    }
    return sender;
  }

  private static async sendEmail(
    to: string,
    subject: string,
    html: string,
    headers?: Record<string, string>
  ) {
    try {
      const message = {
        senderAddress: EmailUtils.getSender(),
        content: { subject, html },
        recipients: { to: [{ address: to }] },
        ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
      };

      const poller = await EmailUtils.getClient().beginSend(message);
      const response = await poller.pollUntilDone();

      return response;
    } catch (error: any) {
      logger.error('Email delivery failed', error);
      throw error;
    }
  }

  static async sendSignupEmail(to: string, username: string) {
    const html = EmailTemplates.signUp(username);
    return await EmailUtils.sendEmail(to, "Welcome to CerviTech!", html);
  }

  static async sendPasswordResetOtpEmail(to: string, username: string, otpCode: string) {
    const html = EmailTemplates.passwordResetOtp(username, otpCode);
    return await EmailUtils.sendEmail(to, "Your CerviTech Password Reset Code", html);
  }

  /**
   * Re-engagement ("We Miss You") email. This is marketing-class mail, so when
   * an unsubscribe URL is supplied it both renders a visible unsubscribe link
   * and sets the RFC 2369 / RFC 8058 `List-Unsubscribe` headers, giving the
   * recipient a one-click opt-out in their mail client and protecting the
   * sender domain's reputation.
   */
  static async sendReminderEmail(to: string, username: string, unsubscribeUrl?: string) {
    const html = EmailTemplates.reminder(username, unsubscribeUrl);
    const headers = unsubscribeUrl
      ? {
          'List-Unsubscribe': `<${unsubscribeUrl}>`,
          // RFC 8058: lets a supporting client POST the above URL for one-click unsubscribe.
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        }
      : undefined;
    return await EmailUtils.sendEmail(to, "We Miss You at CerviTech!", html, headers);
  }

  static async sendAccountDeletionRequest(to: string, username: string, token: string) {
      const html = EmailTemplates.accountDeletionRequest(username, to, token);
      return await EmailUtils.sendEmail(to, "Account Deletion Request", html);
  }


  static async sendAccountDeletionConfirmation(to: string, username: string) {
    const html = EmailTemplates.accountDeletion(username);
    return await EmailUtils.sendEmail(to, "Account Deletion Confirmed", html);
  }
}
