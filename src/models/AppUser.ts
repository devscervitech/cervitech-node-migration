import mongoose, { Schema, Document } from 'mongoose';
import { IUser } from './userFields';
import { MOBILE_CHANNEL } from '../enums/mobileChannel';
import { INeckAngleRecord, NeckAngleRecordSchema } from './NeckAngleRecord';

export interface IAppUser extends IUser {
  fcmToken: string;
  username: string;
  lastLoginDateTime: Date;
  lastSeenAt?: Date;
  allowPushNotifications: boolean;
  allowReminderEmails: boolean;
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
  postureMonitoringEnabled: boolean;
  timezone?: string;
  lastPostureWakeSlotAt?: Date;
  tokenVersion?: number;
}

const AppUserSchema: Schema = new Schema<IAppUser>(
  {
    firstName: { type: String, required: true },
    lastName: { type: String, required: true },
    email: { type: String, required: true, unique: true, trim: true, lowercase: true },
    password: { type: String, required: true },
    pictureUrl: { type: String },
    fcmToken: { type: String },
    username: { type: String, required: true, unique: true, trim: true, lowercase: true },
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
      enum: Object.values(MOBILE_CHANNEL).filter((val) => typeof val === 'number'),
      default: MOBILE_CHANNEL.WEB,
    },
    prompt: { type: Number, default: 5, min: 1 },
    notificationCount: { type: Number },
    deleted: { type: Boolean, default: false },
    lastGoalReminderSentAt: { type: Date },
    lastGoalProgressSentAt: { type: Date },
    lastCheckInReminderSentAt: { type: Date },
    lastBadPostureAlertSentAt: { type: Date },
  },
  { timestamps: true }
);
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
  // SEC-29: incremented atomically by every password reset/change to revoke
  // existing sessions. No default, on purpose: a default could be written back
  // by an unrelated save() and undo a concurrent increment. Absent means 0.
  tokenVersion: { type: Number, min: 0 },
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
