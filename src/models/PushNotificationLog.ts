import { Schema, Document } from 'mongoose';
import mongoose from 'mongoose';

export type PushLogStatus = 'pending' | 'delivered' | 'failed';

export interface IPushNotificationLog extends Document {
  token: string;
  /** Absent for data-only (headless) sends, which have no title; dataType identifies them. */
  title?: string;
  dataType?: string;
  ticketId?: string;
  status: PushLogStatus;
  error?: string;
  sentAt: Date;
  deliveredAt?: Date;
}

export const PushNotificationLogSchema = new Schema<IPushNotificationLog>({
  token: { type: String, required: true },
  // Not required: a data-only wake request has no title, and a required title
  // would make its audit write fail.
  title: { type: String },
  dataType: { type: String },
  ticketId: { type: String },
  status: {
    type: String,
    enum: ['pending', 'delivered', 'failed'],
    default: 'pending',
    required: true,
  },
  error: { type: String },
  sentAt: { type: Date, default: Date.now, required: true },
  deliveredAt: { type: Date },
});

export const PushNotificationLog =
  mongoose.models.PushNotificationLog ||
  mongoose.model<IPushNotificationLog>('PushNotificationLog', PushNotificationLogSchema);
