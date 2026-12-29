import { revokeToken } from '../utils/revokeToken';
import { TokenUtil } from '../utils/token.util';
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { PictureUrlUpdateViewModel } from '../viewmodels/PictureUrlUpdateViewModel';
import { AppUserService } from '../services/appUserServices/appUserService.service';
import { GetUserDataService } from '../services/appUserServices/getUserData';
import { FCMTokenService } from '../services/appUserServices/fcmToken.service';
import { logger } from '../utils/logger';
import { AuthenticatedRequest } from '../middlewares/auth.middleware';
import TokenBlacklist from '../models/TokenBlacklist';
import { CustomException } from '../utils/customException';
import { sendSuccess, sendError, requireAuthenticatedUserId } from '../utils/apiResponse';
import { singleString } from '../utils/compat.util';
import { appUserProfileUpdateSchema } from '../validation/schemas/auth.schema';
import { postureMonitoringSchema } from '../validation/schemas/postureMonitoring.schema';
import {
  getPostureMonitoring,
  updatePostureMonitoring,
} from '../services/appUserServices/postureMonitoring.service';

export class UserController {
  // -------------------------
  // Update profile picture
  // -------------------------
  static async updatePictureUrl(req: AuthenticatedRequest, res: Response): Promise<void> {
    const updateViewModel: PictureUrlUpdateViewModel = {
      userId: (req.user?.userId || '') as unknown as number,
      pictureUrl: req.body.PictureUrl ?? req.body.pictureUrl,
    };

    if (!updateViewModel.userId || !updateViewModel.pictureUrl) {
      sendError(res, 400, 'User ID and Picture URL are required.');
      return;
    }

    try {
      const result = await AppUserService.updatePictureUrlAsync(updateViewModel);
      if (!result) {
        sendError(res, 404, 'User not found or picture could not be updated.');
        return;
      }

      sendSuccess(res, undefined, 'Profile picture updated successfully.', 200);
    } catch (error: any) {
      logger.error('UpdatePictureUrl Error:', error);
      sendError(res, 500, 'Internal server error.');
    }
  }

  // -------------------------
  // Delete user by ID
  // -------------------------
  static async deleteById(req: Request, res: Response): Promise<void> {
    const id = singleString(req.params.id) ?? singleString(req.query.id);
    if (!id) {
      sendError(res, 400, 'User ID is required.');
      return;
    }

    try {
      const result = await AppUserService.deleteByIdAsync(id);
      if (!result) {
        sendError(res, 404, 'User not found.');
        return;
      }

      sendSuccess(res, undefined, 'User deleted successfully.', 200);
    } catch (error: any) {
      logger.error('DeleteById Error:', error);
      sendError(res, 500, 'Failed to delete user.');
    }
  }

  // -------------------------
  // Request account deletion (legacy compatible)
  // -------------------------
  static async deleteMyAccount(req: AuthenticatedRequest, res: Response): Promise<void> {
    const email = req.user?.email;
    if (!email) {
      sendError(res, 400, 'Email is required.');
      return;
    }

    try {
      const result = await AppUserService.deleteAccountRequest(email);
      if (!result) {
        sendError(res, 404, 'Account not found.');
        return;
      }

      sendSuccess(res, undefined, 'Account deletion request submitted successfully.', 200);
    } catch (error: any) {
      logger.error('DeleteMyAccount Error:', error);
      sendError(res, 500, 'Internal server error.');
    }
  }

  // -------------------------
  // Check deletion-request token (safe, non-destructive)
  // -------------------------
  //
  // 400 here is deliberate, and is NOT the 401 that auth.middleware.ts
  // returns for a bad session token. These two routes are unauthenticated by
  // design: the token arrives as a path parameter from an email link, not as
  // a session credential. There is no session to expire and nothing to sign
  // in to, so the failure is a bad request, not a failed authentication.
  //
  // The message is also distinct from the middleware's "Invalid or expired
  // token." All four of these paths used to return that exact string with a
  // 400, so the same words reached clients as 400, 401 and 403 depending on
  // the route -- anything matching on the message classified them wrongly.
  static async checkDeletionRequest(req: Request, res: Response): Promise<void> {
    const token =
      (req.params.token as string) ??
      (req.query.token as string) ??
      req.body.Token ??
      req.body.token;
    if (!token) {
      sendError(res, 400, 'Token is required.');
      return;
    }

    try {
      const blacklisted = await TokenBlacklist.findOne({ token });
      if (blacklisted) {
        sendError(res, 400, 'This token has already been used or is invalid.');
        return;
      }

      const decoded = TokenUtil.verifyToken(token, 'account_deletion');
      if (!decoded?.userId) {
        sendError(res, 400, 'This account-deletion link is invalid or has expired.');
        return;
      }

      sendSuccess(
        res,
        { valid: true, pending: true },
        'Token is valid; deletion is pending confirmation.',
        200
      );
    } catch (error: any) {
      logger.error('CheckDeletionRequest Error:', error);
      sendError(res, 400, 'This account-deletion link is invalid or has expired.');
    }
  }

  // -------------------------
  // Confirm deletion via token (destructive)
  // -------------------------
  static async confirmDeleteMyAccount(req: Request, res: Response): Promise<void> {
    const token =
      (req.params.token as string) ??
      (req.query.token as string) ??
      req.body.Token ??
      req.body.token;
    if (!token) {
      sendError(res, 400, 'Token is required.');
      return;
    }

    try {
      const blacklisted = await TokenBlacklist.findOne({ token });
      if (blacklisted) {
        sendError(res, 400, 'This token has already been used or is invalid.');
        return;
      }

      const decoded = TokenUtil.verifyToken(token, 'account_deletion');
      if (!decoded?.userId) {
        sendError(res, 400, 'This account-deletion link is invalid or has expired.');
        return;
      }

      const result = await AppUserService.deleteByIdAsync(decoded.userId);
      await revokeToken(token);

      if (result) sendSuccess(res, undefined, 'Account deleted successfully.', 200);
      else sendError(res, 404, 'Account not found.');
    } catch (error: any) {
      logger.error('ConfirmDeleteMyAccount Error:', error);
      sendError(res, 400, 'This account-deletion link is invalid or has expired.');
    }
  }

  // -------------------------
  // Unsubscribe from reminder emails (no auth; token from an email link)
  // -------------------------
  //
  // Two shapes for one action. The visible link in the email is a normal
  // browser GET, so that returns a small HTML confirmation page. The
  // `List-Unsubscribe` header advertises one-click (RFC 8058), so a mail
  // provider POSTs the same URL; that returns JSON. Both set
  // `allowReminderEmails = false` and are idempotent, and neither needs a
  // session — like the deletion-request links, the token is the credential, so
  // a bad token is a 400, not the middleware's 401.
  private static unsubscribeConfirmationPage(): string {
    return (
      `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8" />` +
      `<meta name="viewport" content="width=device-width, initial-scale=1" />` +
      `<title>Unsubscribed — CerviTech</title></head>` +
      `<body style="font-family:system-ui,sans-serif;max-width:480px;margin:64px auto;padding:0 20px;text-align:center;color:#020304">` +
      `<h1 style="font-size:20px">You're unsubscribed</h1>` +
      `<p style="font-size:15px;line-height:22px;color:#444">You will no longer receive the monthly "We Miss You" reminder emails from CerviTech. ` +
      `This does not affect password-reset or other account emails. You can turn reminders back on anytime from the app.</p>` +
      `</body></html>`
    );
  }

  static async unsubscribeReminderEmailsPage(req: Request, res: Response): Promise<void> {
    const token = singleString(req.params.token) ?? singleString(req.query.token);
    if (!token) {
      sendError(res, 400, 'Token is required.');
      return;
    }

    try {
      await AppUserService.unsubscribeFromReminderEmails(token);
      res.status(200).type('html').send(UserController.unsubscribeConfirmationPage());
    } catch (error: any) {
      logger.error('UnsubscribeReminderEmailsPage Error:', error);
      sendError(res, 400, 'This unsubscribe link is invalid or has expired.');
    }
  }

  static async unsubscribeReminderEmailsOneClick(req: Request, res: Response): Promise<void> {
    const token = singleString(req.params.token) ?? singleString(req.query.token);
    if (!token) {
      sendError(res, 400, 'Token is required.');
      return;
    }

    try {
      await AppUserService.unsubscribeFromReminderEmails(token);
      sendSuccess(res, undefined, 'You have been unsubscribed from reminder emails.', 200);
    } catch (error: any) {
      logger.error('UnsubscribeReminderEmailsOneClick Error:', error);
      sendError(res, 400, 'This unsubscribe link is invalid or has expired.');
    }
  }

  // -------------------------
  // Toggle push notification preference
  // -------------------------
  static async toggleAllowPushNotifications(
    req: AuthenticatedRequest,
    res: Response
  ): Promise<void> {
    const id = req.user?.userId;
    if (!id) {
      sendError(res, 400, 'User ID is required.');
      return;
    }

    try {
      await AppUserService.toggleAllowPushNotificationsAsync(id);
      sendSuccess(res, undefined, 'Push notification preference updated successfully.', 200);
    } catch (error: any) {
      logger.error('ToggleAllowPushNotifications Error:', error);
      sendError(res, 500, 'Failed to toggle push notifications.');
    }
  }

  // -------------------------
  // Get response rate
  // -------------------------
  static async getResponseRate(req: Request, res: Response) {
    const body = req.body ?? {};
    const id = (req.query.id as string) ?? body.Id ?? body.id ?? '';
    const dateStr = (req.query.date as string) ?? body.date;

    if (!id || !dateStr || isNaN(Date.parse(dateStr))) {
      sendError(res, 400, 'Invalid or missing user ID/date.');
      return;
    }

    if (!mongoose.isValidObjectId(id)) {
      sendError(res, 400, 'Invalid user ID format.');
      return;
    }

    try {
      const date = new Date(dateStr);
      const result = await AppUserService.getResponseRateAsync(id, date);
      res.status(200).json({ success: true, data: result });
    } catch (error: any) {
      logger.error('GetResponseRate Error:', error);
      sendError(res, 500, error?.message || 'Failed to fetch response rate.');
    }
  }

  // -------------------------
  // Record a response to a posture prompt
  // -------------------------
  // The app calls this when the user opens a posture notification. Until it
  // existed every ResponseRate row stayed at response: 0, pinning the figure
  // the Stats tab reports at 0% for everyone.
  static async recordPromptResponse(req: AuthenticatedRequest, res: Response): Promise<void> {
    const userId = requireAuthenticatedUserId(req, res);
    if (!userId) return;

    try {
      const recorded = await AppUserService.postResponseRateAsync(userId);
      sendSuccess(res, { recorded }, 'Response recorded.');
    } catch (error: any) {
      logger.error('RecordPromptResponse Error:', error);
      sendError(res, 500, error?.message || 'Failed to record response.');
    }
  }

  // -------------------------
  // Update user profile
  // -------------------------
  // The id comes only from req.user (the verified token's stored account),
  // never from Id/id/_id in the body, so a caller cannot update another account.
  static async updateUser(req: AuthenticatedRequest, res: Response) {
    const userId = requireAuthenticatedUserId(req, res);
    if (!userId) return;

    const fieldAliases: Record<string, string> = {
      email: 'Email',
      firstName: 'FirstName',
      lastName: 'LastName',
      username: 'Username',
      telephone: 'Telephone',
    };
    const requestBody = req.body;
    if (!requestBody || typeof requestBody !== 'object' || Array.isArray(requestBody)) {
      sendError(res, 400, 'Invalid profile update.');
      return;
    }

    // Legacy clients send their own Id/id/_id in the body. Those keys are
    // accepted and ignored (the account always comes from the token above);
    // any other unknown key is rejected.
    const ignoredIdentityKeys = ['Id', 'id', '_id'];
    const allowedKeys = new Set([
      ...Object.keys(fieldAliases).flatMap((key) => [key, fieldAliases[key]]),
      ...ignoredIdentityKeys,
    ]);
    if (Object.keys(requestBody).some((key) => !allowedKeys.has(key))) {
      sendError(res, 400, 'Invalid profile update.');
      return;
    }

    const candidate: Record<string, unknown> = {};
    for (const [field, alias] of Object.entries(fieldAliases)) {
      const value = requestBody[field] ?? requestBody[alias];
      if (value !== undefined) candidate[field] = value;
    }

    const validation = appUserProfileUpdateSchema.validate(candidate);
    if (validation.error) {
      sendError(res, 400, 'Invalid profile update.');
      return;
    }

    try {
      const updatedUser = await AppUserService.updateUser(userId, validation.value);
      sendSuccess(res, updatedUser, 'User profile updated successfully.', 200);
    } catch (err: any) {
      if (err?.code === 11000 || err?.code === 'PROFILE_CONFLICT') {
        sendError(res, 409, 'Email or username is already in use.');
        return;
      }
      if (err instanceof CustomException) {
        sendError(res, 400, err.message);
        return;
      }
      logger.error('UpdateUser failed', { userId, errorName: err?.name ?? 'UnknownError' });
      sendError(res, 500, 'Failed to update user.');
    }
  }

  // -------------------------
  // Get user by email
  // -------------------------
  static async getByEmail(req: Request, res: Response): Promise<void> {
    const email = req.query.email;
    if (!email || typeof email !== 'string') {
      sendError(res, 400, 'Email is required and must be a string.');
      return;
    }

    try {
      const user = await GetUserDataService.getByEmail(email);
      res.status(200).json({ success: true, data: user });
    } catch (error: any) {
      logger.error('GetByEmail Error:', error);
      if (error instanceof CustomException) sendError(res, 404, error.message);
      else sendError(res, 500, 'Internal server error.');
    }
  }

  // -------------------------
  // Get the authenticated caller's own profile
  // -------------------------
  //
  // The id comes from req.user, which authenticateJWT populates from the
  // current stored record -- never from a param, query or body. A caller
  // cannot aim this at another account.
  static async getMe(req: AuthenticatedRequest, res: Response): Promise<void> {
    const userId = requireAuthenticatedUserId(req, res);
    if (!userId) return;

    try {
      const profile = await GetUserDataService.getOwnProfile(userId);
      sendSuccess(res, profile, 'User profile retrieved successfully.', 200);
    } catch (error: any) {
      logger.error('GetMe Error:', error);
      if (error instanceof CustomException) sendError(res, 404, error.message);
      else sendError(res, 500, 'Internal server error.');
    }
  }

  // Get user profile by Id
  static async fetch_user_profile(req: Request, res: Response): Promise<void> {
    try {
      const id = req.params.id ?? req.query.id;

      if (!id || typeof id !== 'string') {
        sendError(res, 400, 'Id is required and must be a string.');
        return;
      }

      const user = await GetUserDataService.getById(id);
      res.status(200).json({ success: true, data: user });
    } catch (error: any) {
      logger.error('GetById Error:', error);
      if (error instanceof CustomException) sendError(res, 404, error.message);
      else sendError(res, 500, 'Internal server error.');
    }
  }

  // -------------------------
  // Update posture-monitoring consent and time zone (PUSH-01)
  // -------------------------
  // The account comes only from req.user; the body holds the preferences.
  static async updatePostureMonitoring(req: AuthenticatedRequest, res: Response): Promise<void> {
    const userId = requireAuthenticatedUserId(req, res);
    if (!userId) return;

    const { error, value } = postureMonitoringSchema.validate(req.body, { abortEarly: false });
    if (error) {
      sendError(res, 400, 'Invalid posture-monitoring preferences.', error.message);
      return;
    }

    try {
      const preferences = await updatePostureMonitoring(userId, value);
      if (!preferences) {
        sendError(res, 404, 'User not found.');
        return;
      }
      sendSuccess(res, preferences, 'Posture-monitoring preferences updated.', 200);
    } catch (err: any) {
      logger.error('UpdatePostureMonitoring Error:', err);
      sendError(res, 500, 'Internal server error.');
    }
  }

  // -------------------------
  // Read posture-monitoring consent and time zone (PUSH-01)
  // -------------------------
  static async getPostureMonitoring(req: AuthenticatedRequest, res: Response): Promise<void> {
    const userId = requireAuthenticatedUserId(req, res);
    if (!userId) return;

    try {
      const preferences = await getPostureMonitoring(userId);
      if (!preferences) {
        sendError(res, 404, 'User not found.');
        return;
      }
      sendSuccess(res, preferences, 'Posture-monitoring preferences retrieved.', 200);
    } catch (err: any) {
      logger.error('GetPostureMonitoring Error:', err);
      sendError(res, 500, 'Internal server error.');
    }
  }

  // -------------------------
  // Get push notification status
  // -------------------------
  static async getAllowPushNotificationStatus(
    req: AuthenticatedRequest,
    res: Response
  ): Promise<void> {
    const userId = req.user?.userId;
    if (!userId) {
      res.status(401).json({ error: 'Unauthorized' });
      return;
    }

    try {
      const allowPush = await GetUserDataService.getAllowPushNotificationStatus(userId);
      res.status(200).json({ success: true, data: { allowPushNotifications: allowPush } });
    } catch (error: any) {
      logger.error('GetAllowPushNotificationStatus Error:', error);
      sendError(
        res,
        error instanceof CustomException ? 404 : 500,
        error instanceof CustomException ? error.message : 'Internal server error.'
      );
    }
  }

  // -------------------------
  // Get FCM token by username
  // -------------------------
  // -------------------------
  // Update FCM token
  // -------------------------
  static async updateFCMToken(req: AuthenticatedRequest, res: Response): Promise<void> {
    const body = req.body ?? {};
    const fcmToken = (body.FCMToken ?? body.fcmToken ?? body.token) as string;
    const _id = req.user?.userId;

    if (!_id) {
      sendError(res, 401, 'Unauthorized');
      return;
    }

    if (!fcmToken || typeof fcmToken !== 'string') {
      sendError(res, 400, 'Invalid request. Provide valid fcmToken.');
      return;
    }

    try {
      await FCMTokenService.updateFCMToken({ fcmToken, _id });
      sendSuccess(res, undefined, 'FCM token updated successfully.', 200);
    } catch (error: any) {
      logger.error('UpdateFCMToken Error:', error);
      sendError(
        res,
        error instanceof CustomException ? 400 : 500,
        error instanceof CustomException ? error.message : 'Internal server error.'
      );
    }
  }
}
