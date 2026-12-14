import { startOfDayUtc, endOfDayUtc } from '../goalCycle';
import { computeCompliance } from '../goalCycle';
import AppUser, { IAppUser } from '../../models/AppUser';
import ResponseRate from '../../models/ResponseRate';
import { PictureUrlUpdateViewModel } from '../../viewmodels/PictureUrlUpdateViewModel';
import { AppUserResponse, ResponseRateViewModel } from '../../viewmodels/ResponseRateViewModel';
import { Activity } from '../../viewmodels/Activity';
import { CustomException } from '../../utils/customException';
import { NeckAngleRecordModel } from '../../models/NeckAngleRecord';
import { DateLibrary } from '../../utils/dateLibrary';
import { Goal } from '../../models/Goal';
import { GoalCycleCompletionReport } from '../../models/GoalCycleCompletionReport';
import { PushNotificationDriver } from '../pushNotificationDriver';
import { PUSH_CHANNELS, PushNotificationModelDTO } from '../../types/pushNotificationModel.types';
import { logger } from '../../utils/logger';
import { UpdateUserRequest } from '../../types/user.types';
import { AppUserViewModel, toAppUserViewModel } from '../../viewmodels/AppUser.viewmodel';
// import {FCMTokenUpdateViewModel} from "../../viewmodels/FCMTokenUpdateViewModel";
import { TokenUtil } from '../../utils/token.util';
import { EmailUtils } from '../../utils/EmailService/emailutils';

export class AppUserService {
  private static toAppUserResponse(user: IAppUser): AppUserResponse {
    return {
      id: String(user._id),
      username: user.username,
      email: user.email,
      FCMToken: user.fcmToken,
      hasPaid: user.hasPaid,
      firstName: user.firstName,
      lastName: user.lastName,
      pictureUrl: user.pictureUrl,
      isGoalOn: user.isGoalOn,
      allowPushNotifications: user.allowPushNotifications,
      mobileChannel: user.mobileChannel,
      dateRegistered: user.dateRegistered?.toString(),
      responseRate: user.responseRate,
      lastLoginDateTime: user.lastLoginDateTime,
    };
  }

  static async getAppUserResponse(userId: string): Promise<AppUserResponse> {
    if (!userId || userId.trim() === '') {
      throw new CustomException('UserId not provided');
    }

    const user = await AppUser.findById(userId);
    if (!user) {
      throw new CustomException(
        'This user cannot be retrieved at the moment. Please contact support.'
      );
    }

    return this.toAppUserResponse(user);
  }

  // Grants paid entitlement directly. Only call this for a transaction whose
  // status is confirmed Completed -- see TransactionService.transactionRecords.
  static async grantPaidEntitlement(userId: string): Promise<AppUserResponse> {
    try {
      if (!userId || userId.trim() === '') {
        throw new Error('UserId not provided');
      }

      const user = await AppUser.findById(userId);
      if (!user) {
        throw new Error('This user cannot be retrieved at the moment. Please contact support.');
      }

      user.hasPaid = true;
      await user.save();

      return this.toAppUserResponse(user);
    } catch (error) {
      logger.error('Error in grantPaidEntitlement:');
      throw new CustomException('Error updating subscription.');
    }
  }

  static async updatePictureUrlAsync(update: PictureUrlUpdateViewModel): Promise<boolean> {
    if (!update || !update.userId) {
      throw new Error('User ID not provided.');
    }

    const user = await AppUser.findById(update.userId);
    if (!user) {
      throw new Error('User not found. Please contact support.');
    }

    user.pictureUrl = update.pictureUrl ?? user.pictureUrl;
    await user.save();

    return true;
  }

  static async deleteByIdAsync(id: string): Promise<boolean> {
    try {
      const user = await AppUser.findById(id);

      if (!user) {
        throw new CustomException('User does not exist');
      }

      user.deleted = true;
      await user.save();

      try {
        await EmailUtils.sendAccountDeletionConfirmation(user.email, user.username);
      } catch (emailError) {
        logger.error('Failed to send deletion confirmation email:', emailError);
      }

      return true;
    } catch (ex: any) {
      if (ex instanceof CustomException) {
        logger.error(ex);
      } else {
        logger.error('Unexpected error while deleting by ID', { error: ex });
      }
      throw ex;
    }
  }

  static async deleteByEmailAsync(email: string): Promise<boolean> {
    try {
      const normalizedEmail = email.trim().toLowerCase();
      const user = await AppUser.findOne({ email: normalizedEmail });

      if (!user) {
        throw new CustomException('User does not exist');
      }

      user.deleted = true;
      await user.save();

      try {
        await EmailUtils.sendAccountDeletionConfirmation(normalizedEmail, user.username);
      } catch (emailError) {
        logger.error('Failed to send deletion confirmation email:', emailError);
      }

      return true;
    } catch (ex: any) {
      if (ex instanceof CustomException) {
        logger.error(ex);
      } else {
        logger.error('Unexpected error while deleting by email', { error: ex });
      }
      throw ex;
    }
  }

  static async deleteAccountRequest(email: string): Promise<boolean> {
    try {
      const normalizedEmail = email.trim().toLowerCase();
      const user = await AppUser.findOne({ email: normalizedEmail });

      if (!user) {
        throw new CustomException('User does not exist');
      }

      const token = TokenUtil.generateToken(user._id.toString(), 'account_deletion');

      await EmailUtils.sendAccountDeletionRequest(normalizedEmail, user.username, token);

      return true;
    } catch (ex: any) {
      if (ex instanceof CustomException) {
        logger.error(ex);
      } else {
        logger.error('Unexpected error while requesting account deletion', {
          error: ex,
        });
      }
      throw ex;
    }
  }

  static async toggleAllowPushNotificationsAsync(userId: string): Promise<boolean> {
    try {
      if (!userId || userId.trim() === '') {
        throw new Error('UserId not provided');
      }

      const user = await AppUser.findById(userId);
      if (!user) {
        throw new Error('User not found.');
      }

      user.allowPushNotifications = !user.allowPushNotifications;
      await user.save();

      return user.allowPushNotifications;
    } catch (error) {
      logger.error('Error in toggleAllowPushNotificationsAsync:', error);
      throw new CustomException('Error toggling push notifications.');
    }
  }

  /**
   * Honour an email-unsubscribe link by setting `allowReminderEmails = false`
   * for the user the (signed, durable) token identifies. Verifying the token
   * needs no session, so the unsubscribe link works straight from an email.
   * Idempotent: unsubscribing an already-unsubscribed or unknown user is a
   * no-op success, so a client (or a provider's one-click POST) can retry
   * safely and we never reveal whether an address exists.
   */
  static async unsubscribeFromReminderEmails(token: string): Promise<boolean> {
    if (!token || token.trim() === '') {
      throw new CustomException('Unsubscribe token is required.');
    }

    let userId: string;
    try {
      ({ userId } = TokenUtil.verifyToken(token, 'email_unsubscribe'));
    } catch {
      throw new CustomException('This unsubscribe link is invalid or has expired.');
    }

    // updateOne, not save(): a plain save re-validates the whole document and a
    // dormant account may hold a stale field (see the login path's
    // validateModifiedOnly note). A one-field $set avoids that, and writing the
    // same value twice is harmless.
    await AppUser.updateOne({ _id: userId }, { $set: { allowReminderEmails: false } });
    return true;
  }

  static async postResponseRateAsync(userId: string): Promise<boolean> {
    try {
      const responseRate = await ResponseRate.findOneAndUpdate(
        { appUserId: userId, prompt: { $gt: 0 } },
        { $set: { response: 1 } },
        { sort: { dateCreated: -1, _id: -1 }, new: true }
      );
      return responseRate !== null;
    } catch (error: any) {
      logger.error(error.message || 'Unhandled exception in postResponseRate');
      throw error;
    }
  }

  static async getResponseRateAsync(userId: string, day: Date): Promise<ResponseRateViewModel> {
    try {
      const startOfDay = startOfDayUtc(day);

      const endOfDay = endOfDayUtc(day);
      const responseRates = await ResponseRate.find({
        appUserId: userId,
        dateCreated: { $gte: startOfDay, $lte: endOfDay },
      });

      const totalPrompts = responseRates.reduce((sum, r) => sum + (r.prompt || 0), 0);
      const totalResponses = responseRates.reduce((sum, r) => sum + (r.response || 0), 0);

      const groupedByHour: Record<number, { prompts: number; responses: number }> = {};
      responseRates.forEach((entry) => {
        const hour = new Date(entry.dateCreated).getUTCHours();
        if (!groupedByHour[hour]) {
          groupedByHour[hour] = { prompts: 0, responses: 0 };
        }
        groupedByHour[hour].prompts += entry.prompt || 0;
        groupedByHour[hour].responses += entry.response || 0;
      });

      const activity: Activity[] = Object.entries(groupedByHour).map(([hourStr, group]) => {
        const hour = parseInt(hourStr);
        const activityPercentage =
          group.prompts === 0 ? 0 : (group.responses / group.prompts) * 100;
        return { hour, prompts: group.prompts, responses: group.responses, activityPercentage };
      });

      const responseRate = totalPrompts === 0 ? 0 : (totalResponses / totalPrompts) * 100;

      return {
        appUserId: userId,
        responseRate,
        totalPrompts,
        totalResponses,
        activity,
      };
    } catch (error: any) {
      logger.error('Error in getResponseRateAsync:', error?.message || String(error));
      throw new CustomException('Error retrieving response rate.');
    }
  }

  static async calculateAverageOfLastWeekOrDay(
    userId: string,
    frequency: string,
    dateCreated: Date,
    goalId: string
  ): Promise<boolean> {
    try {
      let records;

      if (frequency === 'DAILY') {
        records = await NeckAngleRecordModel.find({
          appUserId: userId,
          dateTimeRecorded: {
            $gte: DateLibrary.getYesterdayDateTime(),
            $lte: new Date(),
          },
        });
      } else if (frequency === 'WEEKLY') {
        records = await NeckAngleRecordModel.find({
          appUserId: userId,
          dateTimeRecorded: {
            $gte: DateLibrary.getLastWeekDateTime(),
            $lte: new Date(),
          },
        });
      } else {
        throw new CustomException('Invalid Goal Frequency');
      }

      if (records.length === 0) return false;

      const average = records.reduce((sum, r) => sum + r.angle, 0) / records.length;
      const goal = await Goal.findById(goalId);
      if (!goal) return false;

      const compliance = computeCompliance(average, goal.targetedAverageNeckAngle);

      const goalCycleReport = new GoalCycleCompletionReport({
        actualAverageNeckAngle: isNaN(average) ? 0 : Math.round(average * 10) / 10,
        complianceInPercentage: isNaN(compliance) ? 0 : compliance,
        dateOfConcludedCycle: new Date(),
        goalId,
      });

      await goalCycleReport.save();

      const userFCMToken = await this.getFCMTokenById(userId);
      if (!userFCMToken) throw new CustomException('User does not have an FCM Token');

      const pushNotificationModel: PushNotificationModelDTO = {
        to: userFCMToken,
        title: 'Your set goal',
        body: `Hi, you scored ${goalCycleReport.complianceInPercentage}/100`,
        channelId: PUSH_CHANNELS.POSTURE_ALERTS, // a goal report
      };

      await PushNotificationDriver.sendPushNotification(pushNotificationModel);

      return true;
    } catch (error) {
      logger.error(error instanceof CustomException ? error.message : String(error));
      throw error;
    }
  }

  static async getFCMTokenById(id: string): Promise<string> {
    try {
      const user = await AppUser.findById(id).exec();
      if (!user) {
        throw new CustomException('User does not exist in our system');
      }
      return user.fcmToken;
    } catch (error) {
      logger.error(error instanceof CustomException ? error.message : String(error));
      throw error;
    }
  }

  static async updateUser(
    userId: string,
    update: UpdateUserRequest
  ): Promise<AppUserViewModel & { neckAngleRecords: IAppUser['neckAngleRecords'] }> {
    if (!userId) {
      throw new CustomException('User Id is missing from request.');
    }

    const user = await AppUser.findById(userId);
    if (!user) {
      throw new CustomException(
        'This user cannot be retrieved at the moment, please contact support.'
      );
    }

    const profileIdentityFilters = [
      ...(update.email !== undefined ? [{ email: update.email }] : []),
      ...(update.username !== undefined ? [{ username: update.username }] : []),
    ];
    if (profileIdentityFilters.length > 0) {
      const conflictingUser = await AppUser.exists({
        $or: profileIdentityFilters,
        _id: { $ne: user._id },
      });
      if (conflictingUser) {
        throw Object.assign(new Error('Email or username already in use.'), {
          code: 'PROFILE_CONFLICT',
        });
      }
    }

    // B17: assign only the fields the request supplied. Reassigning a stored
    // value runs the model's trim/lowercase setters, so `user.username =
    // user.username` would silently rewrite a legacy unnormalized username
    // during an unrelated change (and could fail with a duplicate key against
    // a near-duplicate account). Legacy values are normalized only by the
    // username/email migration.
    if (update.email !== undefined) user.email = update.email;
    if (update.firstName !== undefined) user.firstName = update.firstName;
    if (update.lastName !== undefined) user.lastName = update.lastName;
    if (update.username !== undefined) user.username = update.username;
    if (update.telephone !== undefined) user.telephone = update.telephone;

    await user.save();

    return { ...toAppUserViewModel(user), neckAngleRecords: user.neckAngleRecords ?? [] };
  }

  static async emailAlreadyExistsAsync(email: string): Promise<boolean> {
    const normalizedEmail = email.trim().toLowerCase();

    const exists = await AppUser.exists({ email: normalizedEmail });

    return !!exists; // convert result to true/false
  }
}
