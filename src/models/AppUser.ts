import mongoose, { Schema, Document } from 'mongoose';
import { IUser } from './userFields';
import { MOBILE_CHANNEL } from '../enums/mobileChannel';
import { INeckAngleRecord, NeckAngleRecordSchema } from './NeckAngleRecord';

export interface IAppUser extends IUser {
  fcmToken: string;
  username: string;
  lastLoginDateTime: Date;
  /**
   * Last time the user was seen using the app: stamped on authenticated
   * requests (throttled), at signup and at login. The reminder job's activity
   * signal — lastLoginDateTime only records the last password entry, and the
   * app restores sessions from a stored token without re-logging in.
   */
  lastSeenAt?: Date;
  allowPushNotifications: boolean;
  /** Email-channel opt-out for re-engagement mail; toggled off by the unsubscribe link. */
  allowReminderEmails: boolean;
  /** Consecutive monthly reminder emails sent while dormant; reset to 0 when the user is next active (lastSeenAt stamp or login), capped by REMINDER_MAX_EMAILS. */
  reminderEmailCount: number;
  hasPaid: boolean;
  isGoalOn: boolean;
  responseRate: number;
  neckAngleRecords: INeckAngleRecord[];
  mobileChannel: MOBILE_CHANNEL; // Now uses number enum
  prompt: number;
  notificationCount?: number;
  currentTargetedAverageNeckAngle: number;
  notificationResponse?: number;
  deleted: boolean;
  dateRegistered: Date; // Keep as Date type
  lastGoalReminderSentAt?: Date;
  lastGoalProgressSentAt?: Date;
  lastCheckInReminderSentAt?: Date;
  lastBadPostureAlertSentAt?: Date;
  /**
   * PUSH-01: consent to hourly background posture sampling (data-only wake
   * pushes). Separate from allowPushNotifications, which is consent to
   * visible notifications only.
   */
  postureMonitoringEnabled: boolean;
  /** IANA time zone (e.g. "Africa/Lagos") that bounds wake requests to the user's daytime. */
  timezone?: string;
  /** Start of the last UTC hour slot a wake request was claimed for; the per-user/per-slot claim. */
  lastPostureWakeSlotAt?: Date;
}

const AppUserSchema: Schema = new Schema<IAppUser>({
  firstName: { type: String, required: true },
  lastName: { type: String, required: true },
  email: { type: String, required: true, unique: true },
  password: { type: String, required: true },
  pictureUrl: { type: String },
  fcmToken: { type: String },
  username: { type: String, required: true, unique: true },
  lastLoginDateTime: { type: Date, default: Date.now },
  // No default: a missing value means "no activity evidence", which the reminder
  // job treats as not-inactive (never emailed blind). Backfill fills it.
  lastSeenAt: { type: Date },
  allowPushNotifications: { type: Boolean, default: true },
  allowReminderEmails: { type: Boolean, default: true },
  reminderEmailCount: { type: Number, default: 0 },
  hasPaid: { type: Boolean, default: false },
  isGoalOn: { type: Boolean, default: false },
  responseRate: { type: Number, default: 0 },
  notificationResponse: { type: Number },
  currentTargetedAverageNeckAngle: { type: Number, default: 0 }, 
  dateRegistered: { type: Date, default: Date.now }, 

  neckAngleRecords: [NeckAngleRecordSchema],

  mobileChannel: {
    type: Number, 
    enum: Object.values(MOBILE_CHANNEL).filter(val => typeof val === 'number'), 
    default: MOBILE_CHANNEL.WEB,
  },
  prompt: { type: Number, default: 5, min: 1 },
  notificationCount: { type: Number },
  deleted: { type: Boolean, default: false },
  lastGoalReminderSentAt: { type: Date },
  lastGoalProgressSentAt: { type: Date },
  lastCheckInReminderSentAt: { type: Date },
  lastBadPostureAlertSentAt: { type: Date },
  // Off unless the user turns it on; never inferred from allowPushNotifications.
  postureMonitoringEnabled: { type: Boolean, default: false },
  timezone: { type: String },
  lastPostureWakeSlotAt: { type: Date },
}, { timestamps: true });

// The hourly wake job reads only monitoring users; index just those.
AppUserSchema.index(
  { postureMonitoringEnabled: 1 },
  {
    name: 'postureMonitoringEnabled_true',
    partialFilterExpression: { postureMonitoringEnabled: true },
  }
);

const AppUser = mongoose.models.AppUser || mongoose.model<IAppUser>('AppUser', AppUserSchema);

export default AppUser;
