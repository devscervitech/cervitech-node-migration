import OtpCode, { OTP_REALMS, OTP_RESET_PURPOSE, type OtpRealm } from '../models/OtpCode';
import { HashUtil } from '../utils/hash';
import { OTP_CONFIG, generateOtpCode } from '../utils/otp.util';
import { EmailUtils } from '../utils/EmailService/emailutils';
import { logger } from '../utils/logger';

const GENERIC_RESET_MESSAGE =
  'If the account exists, a password reset code has been sent to the email';

/** The account a reset code belongs to. */
export interface OtpSubject {
  realm: OtpRealm;
  accountId: string;
  email: string;
}

/**
 * Query scope for one account's reset codes (SEC-03). Every read, count and
 * delete uses all four fields, so a code issued for one realm or account can
 * never be found, counted, replaced or verified for another. Records written
 * before the realm/account fields existed match no scope and cannot verify.
 */
function resetCodeScope({ realm, accountId, email }: OtpSubject) {
  // Fail loudly rather than build a filter with an undefined field, which a
  // query would otherwise drop and match more records than intended.
  if (!OTP_REALMS.includes(realm)) throw new Error('Unknown OTP realm');
  const account = String(accountId ?? '').trim();
  if (!account) throw new Error('OTP account is required');

  return {
    realm,
    purpose: OTP_RESET_PURPOSE[realm],
    email: email.toLowerCase().trim(),
    accountId: account,
  };
}

export class OtpService {
  static genericMessage() {
    return GENERIC_RESET_MESSAGE;
  }

  /**
   * Issues and emails a reset code. Never returns or logs the code, whatever
   * OTP_DEBUG says. Throws if the email cannot be sent; callers must keep their
   * public response generic.
   */
  static async issueResetCode(subject: OtpSubject & { username: string }): Promise<void> {
    const scope = resetCodeScope(subject);

    const recent = await OtpCode.findOne({
      ...scope,
      createdAt: { $gt: new Date(Date.now() - OTP_CONFIG.resendCooldownSeconds * 1000) },
    });
    if (recent) return;

    const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
    const recentCount = await OtpCode.countDocuments({
      ...scope,
      createdAt: { $gt: hourAgo },
    });
    if (recentCount >= OTP_CONFIG.hourlyCap) return;

    const code = generateOtpCode();
    const hashed = await HashUtil.hash(code);

    await OtpCode.deleteMany(scope);
    await OtpCode.create({
      ...scope,
      code: hashed,
      attempts: 0,
      expiresAt: new Date(Date.now() + OTP_CONFIG.expiryMinutes * 60 * 1000),
    });

    try {
      await EmailUtils.sendPasswordResetOtpEmail(scope.email, subject.username, code);
    } catch (err: any) {
      logger.error('Failed to send OTP email', { realm: scope.realm, error: err });
      throw new Error('Failed to send password reset email');
    }
  }

  /** Verifies and consumes the latest unexpired code for exactly this account. */
  static async verifyResetCode(subject: OtpSubject, otp: string): Promise<void> {
    const record = await OtpCode.findOne({
      ...resetCodeScope(subject),
      expiresAt: { $gt: new Date() },
    }).sort({ createdAt: -1 });

    if (!record) throw new Error('Invalid or expired OTP');

    const valid = await HashUtil.compare(otp, record.code);
    if (!valid) {
      record.attempts += 1;
      if (record.attempts >= OTP_CONFIG.maxAttempts) {
        await OtpCode.deleteOne({ _id: record._id });
      } else {
        await record.save();
      }
      throw new Error('Invalid or expired OTP');
    }

    await OtpCode.deleteOne({ _id: record._id });
  }
}
