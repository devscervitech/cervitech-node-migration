import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import type { IAppUser } from "../models/AppUser";
import type { IBackofficeUser } from "../models/BackOfficeUser";
import AppUser from "../models/AppUser";
import BackofficeUser from "../models/BackOfficeUser";
import { readSigningSecret } from "../config/runtime";
import dotenv from "dotenv";
dotenv.config();

// Secrets are read when a token is signed or verified, not at import, so a
// missing value cannot throw while the app's modules load. Startup validates
// all three first (validateStartupConfig) and refuses to start without them.
const appUserSecret = () => readSigningSecret("APP_USER_JWT_SECRET");
const backofficeSecret = () => readSigningSecret("BACKOFFICE_JWT_SECRET");
const generalTokenSecret = () => readSigningSecret("GENERAL_TOKEN_SECRET");
export class InvalidTokenError extends Error {}

export interface BaseTokenPayload {
  userId: string;
  role?: "APP_USER" | "BACKOFFICE_USER";
  username?: string;
  email?: string;
  accessLevel?: string;
  iat?: number;
  exp?: number;
}

export type GeneralTokenPurpose = "password_reset" | "account_deletion" | "email_unsubscribe";

export type UserTokenRole = "APP_USER" | "BACKOFFICE_USER";

/** True only for the two roles this API issues user tokens for. */
export function isUserTokenRole(role: unknown): role is UserTokenRole {
  return role === "APP_USER" || role === "BACKOFFICE_USER";
}

/**
 * Minimal, validated view of the account a verified user token belongs to.
 * Built from raw stored values (no schema defaults or result casting).
 * accessLevel is retained as a claim for compatibility; authorization uses
 * the current database value returned in this account view.
 */
export type AuthenticatedAccount =
  | {
      role: "APP_USER";
      userId: string;
      username?: string;
      email?: string;
      /** Raw stored lastSeenAt, so authenticateJWT can throttle the activity stamp without another query. */
      lastSeenAt?: Date;
    }
  | {
      role: "BACKOFFICE_USER";
      userId: string;
      username?: string;
      email?: string;
      accessLevel?: string;
      /** true unless the stored value is exactly boolean false (fail closed). */
      readOnly: boolean;
    };

const asOptionalString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/**
 * Raw stored `deleted` values that count as "not deleted": absent/null, or a
 * value Mongoose's Boolean cast maps to false. This keeps the outcome the
 * previously hydrated document produced for every castable value, and rejects
 * anything Mongoose could not cast (fail closed).
 */
const isStoredNotDeleted = (value: unknown): boolean =>
  value == null || mongoose.Schema.Types.Boolean.convertToFalse.has(value);

export class TokenUtil {
  // 🔹 App User Auth Token
  static generateAppUserToken(user: IAppUser): string {
    const payload: BaseTokenPayload = {
      userId: String(user._id),
      role: "APP_USER",
      username: user.username,
      email: user.email,
    };
    return jwt.sign(payload, appUserSecret(), { expiresIn: "2h" });
  }

  // 🔹 Backoffice Auth Token
  static generateBackofficeUserToken(user: IBackofficeUser): string {
    const payload: BaseTokenPayload = {
      userId: String(user._id),
      role: "BACKOFFICE_USER",
      username: user.username,
      email: user.email,
      accessLevel: user.accessLevel,
    };
    return jwt.sign(payload, backofficeSecret(), { expiresIn: "2h" });
  }

  // General-purpose Token (for password reset, account deletion, etc.)
  //
  // `expiresIn` defaults to 30m, which suits the reset/deletion flows that act
  // immediately. The email-unsubscribe link lives in a recurring email a user
  // may open months later, so it is minted with a long lifetime (see
  // generateUnsubscribeToken) — a short expiry there would leave an unsubscribe
  // link that silently stops working.
  static generateToken(
    identifier: string,
    purpose: GeneralTokenPurpose,
    email?: string,
    realm: "APP_USER" | "BACKOFFICE_USER" = "APP_USER",
    expiresIn: string = "30m"
  ): string {
  const payload: { userId: string; purpose: GeneralTokenPurpose; email?: string } = {
    userId: identifier,
    purpose,
  };
  if (email) payload.email = email;
  return jwt.sign(payload, generalTokenSecret(), { expiresIn, audience: `${realm}:${purpose}` } as jwt.SignOptions);
}

  /**
   * Durable, signed token for the one-click email unsubscribe link. Long-lived
   * (10 years) because it travels in mail a dormant user may open much later;
   * it only toggles the email opt-out, so a long life is low risk, and it is
   * signed so it cannot be forged to unsubscribe an arbitrary address.
   */
  static generateUnsubscribeToken(userId: string, email?: string): string {
    return TokenUtil.generateToken(userId, "email_unsubscribe", email, "APP_USER", "3650d");
  }

static verifyToken(
  token: string,
  expectedPurpose: GeneralTokenPurpose,
  realm: "APP_USER" | "BACKOFFICE_USER" = "APP_USER"
): { userId: string; purpose: GeneralTokenPurpose; email?: string } {
  const secret = generalTokenSecret();
  let decoded: { userId: string; purpose?: GeneralTokenPurpose; email?: string };
  try {
    decoded = jwt.verify(token, secret, { audience: `${realm}:${expectedPurpose}` }) as {
      userId: string;
      purpose?: GeneralTokenPurpose;
      email?: string;
    };
  } catch {
    throw new Error("Invalid or expired general token");
  }

  if (decoded.purpose !== expectedPurpose) {
    throw new Error("Token is not valid for this operation");
  }

  return decoded as { userId: string; purpose: GeneralTokenPurpose; email?: string };
}

static async verifyUserToken(token: string): Promise<BaseTokenPayload> {
  const { payload } = await TokenUtil.verifyUserTokenWithAccount(token);
  return payload;
}

/**
 * Verifies a user token and returns the verified payload together with a
 * minimal record of the current account. Callers that make authorization
 * decisions (e.g. back-office readOnly) must use the account, not the claims.
 * Performs the same single findById lookup verifyUserToken always did, but
 * reads only the needed fields as raw stored values (lean, no defaults).
 */
static async verifyUserTokenWithAccount(
  token: string
): Promise<{ payload: BaseTokenPayload; account: AuthenticatedAccount }> {
  let payload: BaseTokenPayload;
  try {
    const decoded = jwt.decode(token) as BaseTokenPayload | null;
    if (!decoded || !isUserTokenRole(decoded.role)) throw new Error("Invalid token structure");

    const secret =
      decoded.role === "BACKOFFICE_USER" ? backofficeSecret() : appUserSecret();

    payload = jwt.verify(token, secret) as BaseTokenPayload;
    if (payload.role !== decoded.role) throw new Error("Invalid token structure");

    if (!payload.userId) throw new Error('Missing user ID');
  } catch {
    throw new InvalidTokenError('Invalid or expired token');
  }
    if (payload.role === "APP_USER") {
      const user = await AppUser.findById(payload.userId)
        .select("username email deleted lastSeenAt")
        .lean<Record<string, unknown>>();

      if (!user) throw new InvalidTokenError("User not found");
      // ✅ Check if the user is deleted
      if (!isStoredNotDeleted(user.deleted)) throw new InvalidTokenError("User account is deleted");

      return {
        payload,
        account: {
          role: "APP_USER",
          userId: String(user._id),
          username: asOptionalString(user.username),
          email: asOptionalString(user.email),
          lastSeenAt: user.lastSeenAt instanceof Date ? user.lastSeenAt : undefined,
        },
      };
    }

    const user = await BackofficeUser.findById(payload.userId)
      .select("username email accessLevel readOnly")
      .lean<Record<string, unknown>>();

    if (!user) throw new InvalidTokenError("User not found");
    // BackofficeUser has no `deleted` path; it was never a rejection reason.

    return {
      payload,
      account: {
        role: "BACKOFFICE_USER",
        userId: String(user._id),
        username: asOptionalString(user.username),
        email: asOptionalString(user.email),
        accessLevel: asOptionalString(user.accessLevel),
        readOnly: user.readOnly !== false,
      },
    };
}
}
