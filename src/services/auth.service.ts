import { revokeToken } from '../utils/revokeToken';
// ✅ Always include `.js` extensions for relative imports in Node16/ESM mode
import { HashUtil } from '../utils/hash.js';
import {
  SignupRequest,
  SignupResponse,
  PasswordResetTokenRequest,
  SendPasswordTokenResponse,
  PasswordResetResponse,
  PasswordResetRequest,
  VerifyOtpRequest,
  VerifyOtpResponse,
} from '../viewmodels/auth.viewmodel.js';
import {
  LoginResponse,
  LoginRequest,
  LoginResponseResult,
  LogoutRequest,
  LogoutResponse,
} from '../types/auth.types.js';
import {
  TokenUtil,
  TOKEN_VERSION_WRITE_GUARD,
  passwordUpdateRevokingSessions,
  sessionVersionForLogin,
  tokenVersionSnapshotFilter,
} from '../utils/token.util.js';
import { MOBILE_CHANNEL } from '../enums/mobileChannel.js';
import TokenBlacklist from '../models/TokenBlacklist.js';
import AppUser from '../models/AppUser.js';
import { logger } from '../utils/logger.js';
import { DateLibrary } from '../utils/dateLibrary.js';
import { OtpService } from './otp.service.js';
import { EmailUtils } from '../utils/EmailService/emailutils.js';
import { AuthValidation } from '../validation/authValidation.js';
import { getLatestGoal } from './goalLookup.service.js';
import { toAppUserViewModel } from '../viewmodels/AppUser.viewmodel.js';
import {
  normalizePassword,
  performDummyPasswordVerification,
  verifyPasswordInput,
} from '../utils/password.util.js';
import { passwordPolicySchema } from '../validation/schemas/auth.schema.js';

function formatValidationError(error: { details: Array<{ message: string }> }): string {
  return error.details.map(({ message }) => message.replace(/\"/g, '')).join('; ');
}

// The reset controller returns err.message to the client, so a refused or
// failed password write must surface only this text: never a database error,
// which can name the account and its stored fields.
const PASSWORD_RESET_FAILED = 'Password reset failed. Please request a new reset code.';

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

type ChangePasswordResult =
  | { success: true; message: string }
  | { success: false; message: string; code?: 'INVALID_NEW_PASSWORD' };

export class AuthService {
  static async signup(data: SignupRequest): Promise<SignupResponse> {
    const validation = AuthValidation.signupValidation(data);
    if (!validation.valid) {
      return {
        success: false,
        message: validation.error,
      };
    }

    const { password, confirmPassword, ...userData } = validation.value;
    const existing = await AppUser.findOne({ email: userData.email });
    if (existing) {
      return {
        success: false,
        message: 'Email already in use',
      };
    }

    const normalizedPassword = normalizePassword(password);
    if (!normalizedPassword) {
      return { success: false, message: 'Password cannot be empty' };
    }
    const hashedPassword = await HashUtil.hash(normalizedPassword);
    const email = userData.email.toLowerCase().trim();

    try {
      const createdUser = await AppUser.create({
        ...userData,
        firstName: userData.firstName.trim(),
        lastName: userData.lastName.trim(),
        email,
        password: hashedPassword,
        username: userData.username,
        pictureUrl: userData.pictureUrl || '',
        fcmToken: userData.fcmToken || '',
        lastLoginDateTime: new Date(),
        lastSeenAt: new Date(),
        allowPushNotifications: true,
        hasPaid: false,
        isGoalOn: false,
        responseRate: 0,
        neckAngleRecords: [],
        mobileChannel: userData.mobileChannel || MOBILE_CHANNEL.WEB,
        prompt: 5,
        notificationCount: 0,
        currentTargetedAverageNeckAngle: 0,
        dateRegistered: new Date(),
        deleted: false,
      });

      const userObj = createdUser.toObject();
      delete userObj.password;

      try {
        await EmailUtils.sendSignupEmail(email, userData.username);
      } catch (error) {
        // Log the actual cause (EmailConfigurationError, an ACS rejection, a bad
        // sender domain). The previous code logged `mailResp`, which is always
        // undefined in this branch because the throwing assignment never
        // completed — so every welcome-email failure produced the same empty
        // warning. The send staying non-fatal to signup is intentional.
        logger.warn('Signup email failed', {
          email,
          errorName: error instanceof Error ? error.name : 'UnknownError',
          errorMessage: error instanceof Error ? error.message : String(error),
        });
      }

      return {
        success: true,
        message: 'Signup successful',
        data: userObj,
      };
    } catch (error: any) {
      if (error.code === 11000) {
        const field = Object.keys(error.keyValue)[0];
        const value = error.keyValue[field];
        return {
          success: false,
          message: `${field} '${value}' is already taken`,
        };
      }

      logger.error(`Signup failed: ${error.message}`);
      return {
        success: false,
        message: 'Internal server error occurred during signup',
      };
    }
  }

  static async changePassword(
    userId: string,
    formerPassword: string,
    newPassword: string
  ): Promise<ChangePasswordResult> {
    const user = await AppUser.findById(userId);

    if (!user) {
      return { success: false, message: 'User does not exist in database' };
    }

    const password = user.password;
    const same = await verifyPasswordInput(formerPassword, password);

    if (!same.isValid) {
      return { success: false, message: 'Incorrect former password, Try again or RESET password' };
    }
    const passwordValidation = passwordPolicySchema.validate(newPassword, { abortEarly: false });
    if (passwordValidation.error) {
      return {
        success: false,
        code: 'INVALID_NEW_PASSWORD',
        message: formatValidationError(passwordValidation.error),
      };
    }
    const newPassHash = await HashUtil.hash(passwordValidation.value);

    // SEC-29: the password and the session version change in one write, which
    // revokes every existing session, this one included. The guard refuses the
    // write when the stored version is malformed; that surfaces as the
    // controller's generic 500.
    const result = await AppUser.updateOne(
      { _id: userId, ...TOKEN_VERSION_WRITE_GUARD },
      passwordUpdateRevokingSessions(newPassHash)
    );
    if (result.matchedCount === 0) throw new Error('Password change was not applied');

    return { success: true, message: 'Password change Successful' };
  }

  static async sendPasswordResetToken({
    email,
  }: PasswordResetTokenRequest): Promise<SendPasswordTokenResponse> {
    const user = await AppUser.findOne({ email: email.toLowerCase().trim() });
    if (!user) {
      return { success: true, message: OtpService.genericMessage() };
    }

    try {
      await OtpService.issueResetCode({
        realm: 'APP_USER',
        accountId: String(user._id),
        email: user.email,
        username: user.username,
      });
    } catch (error) {
      // SEC-03: same public response as an unknown address. Mail or OTP
      // failures stay in server logs; no provider detail or code is returned.
      logger.error('App password reset request failed', {
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }

    return { success: true, message: OtpService.genericMessage() };
  }

  static async verifyResetOtp({ email, otp }: VerifyOtpRequest): Promise<VerifyOtpResponse> {
    const user = await AppUser.findOne({ email: email.toLowerCase().trim() });
    if (!user) {
      return { success: false, message: 'Invalid or expired OTP' };
    }

    try {
      await OtpService.verifyResetCode(
        { realm: 'APP_USER', accountId: String(user._id), email: user.email },
        otp
      );
    } catch (err: any) {
      return { success: false, message: err.message || 'Invalid or expired OTP' };
    }

    const token = TokenUtil.generateToken(user._id.toString(), 'password_reset');

    return { success: true, message: 'OTP verified successfully', token };
  }

  static async resetPassword({
    token,
    newPassword,
  }: PasswordResetRequest): Promise<PasswordResetResponse> {
    const blacklisted = await TokenBlacklist.findOne({ token });
    if (blacklisted) throw new Error('This token has already been used or is invalid');

    const { userId } = TokenUtil.verifyToken(token, 'password_reset');

    const passwordValidation = passwordPolicySchema.validate(newPassword, { abortEarly: false });
    if (passwordValidation.error) throw new Error(formatValidationError(passwordValidation.error));

    const hashed = await HashUtil.hash(passwordValidation.value);

    // SEC-29: one atomic write sets the password and revokes every existing
    // session. Unmatched (unknown account, or a malformed stored version the
    // guard refuses) and database failures all return the same generic error.
    let matched = 0;
    try {
      const result = await AppUser.updateOne(
        { _id: userId, ...TOKEN_VERSION_WRITE_GUARD },
        passwordUpdateRevokingSessions(hashed)
      );
      matched = result.matchedCount;
    } catch (error) {
      logger.error('App password reset write failed', {
        error: error instanceof Error ? error.name : 'Unknown error',
      });
    }
    if (matched === 0) throw new Error(PASSWORD_RESET_FAILED);

    await revokeToken(token);

    return { success: true, message: 'Password reset successfully' };
  }

  static async authenticatev1(model: LoginRequest): Promise<LoginResponseResult> {
    const validation = AuthValidation.loginValidation(model);
    if (!validation.valid) {
      return {
        success: false,
        message: validation.error,
      };
    }

    const { emailOrUsername, password, mobileChannel } = validation.value;

    // SEC-29: one raw read supplies both the password hash this login verifies
    // and the session version it signs, so a reset that lands after this read
    // leaves the login holding the old version and its token already revoked.
    // The document is hydrated from that same snapshot for the login save.
    const stored = await AppUser.findOne({
      $or: [{ email: emailOrUsername }, { username: emailOrUsername }],
    }).lean<Record<string, unknown>>();

    const invalidCredentials: LoginResponseResult = {
      success: false,
      message: 'Invalid email/username or password.',
    };

    // Unknown, deleted and hash-less accounts do the same bcrypt work as a wrong
    // password before failing, so response time does not reveal which accounts
    // exist. Nothing account-specific is logged or returned.
    // Tested on the raw snapshot, before hydrating: an unknown account must do
    // the same work as a known one, and hydrate() on a missing document is not
    // an option anyway.
    if (!stored || stored.deleted || !stored.password) {
      await performDummyPasswordVerification(password, model.password);
      return invalidCredentials;
    }

    const user = AppUser.hydrate(stored);

    const passwordCheck = await verifyPasswordInput(password, user.password, model.password);
    if (!passwordCheck.isValid) return invalidCredentials;

    // Malformed stored version: no session is issued (controller's generic 500).
    const tokenVersion = sessionVersionForLogin(stored.tokenVersion);

    if (passwordCheck.needsRehash) {
      // This branch is reachable only once the password has already verified,
      // so a more specific message leaks nothing an attacker does not already
      // know -- unlike the failures above, which must stay indistinguishable.
      const incorrectPassword: LoginResponseResult = {
        success: false,
        message: 'An incorrect password provided. Please check password and try again.',
      };

      // Applies only while the verified hash and version are still stored. A
      // reset or change since the read means the old password is no longer
      // valid: refuse the login rather than restore the old credential.
      const rehash = await AppUser.updateOne(
        { _id: stored._id, password: stored.password, ...tokenVersionSnapshotFilter(stored.tokenVersion) },
        { $set: { password: await HashUtil.hash(passwordCheck.normalizedPassword) } }
      );
      if (rehash.matchedCount === 0) return incorrectPassword;
    }

    // The save below writes only the login fields set here; the password is
    // never part of it, so a stale document cannot overwrite a reset.
    user.lastLoginDateTime = new Date();
    // Signing in is activity too; keeps the reminder's activity signal current.
    user.lastSeenAt = user.lastLoginDateTime;
    user.mobileChannel = mobileChannel;
    // The user is back, so clear the dormancy-reminder cap — a future lapse
    // starts counting from zero rather than staying permanently suppressed.
    user.reminderEmailCount = 0;

    // validateModifiedOnly, because a plain save() re-validates every path on
    // the document: one stale field written by an older version of the app is
    // then enough to reject a login whose password has already verified. That
    // is exactly what `prompt: 0` records did once `min: 1` was added to
    // AppUserSchema (see scripts/migrate-app-user-prompt.ts) -- a 500 on
    // correct credentials for every pre-existing account. Signing in must not
    // depend on fields it never touches. The three paths set above are still
    // validated; untouched ones are left to the migration.
    await user.save({ validateModifiedOnly: true });

    const token = TokenUtil.generateAppUserToken(user, tokenVersion);

    let currentTargetedAverageNeckAngle = 0;
    const lastSetGoal = await getLatestGoal(String(user._id));
    if (lastSetGoal) {
      currentTargetedAverageNeckAngle = lastSetGoal.targetedAverageNeckAngle;
    }

    return {
      success: true,
      message: 'Authentication successful',
      data: {
        ...toAppUserViewModel(user),
        notificationCount: user.notificationCount ?? 0,
        currentTargetedAverageNeckAngle,
        token,
      },
    };
  }

  static async logout(logoutInfo: LogoutRequest): Promise<LogoutResponse> {
    const { userId, token } = logoutInfo;

    const validationError = AuthValidation.logoutValidation(logoutInfo);
    if (validationError) {
      return {
        success: false,
        message: validationError,
      };
    }

    const user = await AppUser.findById(userId);
    if (!user) {
      return {
        success: false,
        message: 'User not found',
      };
    }

    try {
      await revokeToken(token);

      user.fcmToken = '';
      await user.save();

      return {
        success: true,
        message: 'Logout successful',
      };
    } catch (error: unknown) {
      const err = error instanceof Error ? error : new Error('Unknown error');
      logger.error(`Logout failed: ${err.message}`);

      return {
        success: false,
        message: 'Internal server error during logout',
      };
    }
  }

  /**
   * B17: exact, index-backed equality on the normalized username. Usernames are
   * stored trimmed and lowercased (signup, profile update and the AppUser
   * model setters; legacy rows by scripts/migrate-app-user-identities.ts), so
   * no case-insensitive $regex is needed. `$eq` keeps the value a literal even
   * if a non-string ever reached this point.
   */
  static async usernameAlreadyExists(username: string): Promise<boolean> {
    if (typeof username !== 'string') throw new TypeError('Username must be a string');
    const normalizedUsername = username.trim().toLowerCase();
    const exists = await AppUser.exists({ username: { $eq: normalizedUsername } });
    return !!exists;
  }

  static async isValidEmail(email: string): Promise<boolean> {
    const trimmedEmail = email.trim();
    if (trimmedEmail.endsWith('.')) return false;
    try {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      return emailRegex.test(trimmedEmail);
    } catch {
      return false;
    }
  }
}
