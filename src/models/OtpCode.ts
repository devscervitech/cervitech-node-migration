import { Schema, model } from 'mongoose';

/** Account realms that can hold password-reset codes. */
export const OTP_REALMS = ['APP_USER', 'BACKOFFICE_USER'] as const;
export type OtpRealm = (typeof OTP_REALMS)[number];

/** Each realm has its own purpose, so a code is never shared across realms. */
export const OTP_RESET_PURPOSE: Record<OtpRealm, string> = {
  APP_USER: 'app:password_reset',
  BACKOFFICE_USER: 'backoffice:password_reset',
};

export interface IOtpCode {
  realm: OtpRealm;
  accountId: string;
  email: string;
  code: string;
  purpose: string;
  attempts: number;
  expiresAt: Date;
  createdAt: Date;
}

// SEC-03: a code is bound to one realm, one purpose and one account. Records
// written before this change have no realm or account and match no query, so
// they can never verify; the createdAt TTL removes them within 30 minutes.
const OtpCodeSchema = new Schema<IOtpCode>({
  realm: { type: String, enum: OTP_REALMS, required: true },
  accountId: { type: String, required: true },
  email: { type: String, required: true, index: true },
  code: { type: String, required: true },
  purpose: { type: String, enum: Object.values(OTP_RESET_PURPOSE), required: true },
  attempts: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true },
  createdAt: { type: Date, default: Date.now, expires: '30m' },
});

OtpCodeSchema.index({ realm: 1, purpose: 1, email: 1, accountId: 1, createdAt: -1 });

const OtpCode = model<IOtpCode>('OtpCode', OtpCodeSchema);
export default OtpCode;
