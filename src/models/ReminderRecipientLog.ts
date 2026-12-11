import mongoose, { Schema, Document } from 'mongoose';

/**
 * A single recipient's state for one monthly reminder run, keyed by
 * `(job, monthKey, userId)`. The status strings mirror the `RecipientRecordState`
 * shape in `src/jobs/monthlyReminder.recipients.ts`:
 * - `claimed` — a claim is open (an attempt is, or was, in flight) since `claimedAt`.
 * - `sent`    — the email was recorded as delivered to the email service.
 * - `failed`  — the send threw; `attempts` is how many times it has been claimed.
 * - `unknown` — a prior claim went stale and was resolved as `unknown`.
 */
export type ReminderRecipientStatus = 'claimed' | 'sent' | 'failed' | 'unknown';

export interface IReminderRecipientLog extends Document {
  job: string;
  monthKey: string;
  userId: mongoose.Types.ObjectId;
  status: ReminderRecipientStatus;
  attempts: number;
  claimedAt?: Date;
  sentAt?: Date;
  lastError?: string;
}

const ReminderRecipientLogSchema: Schema = new Schema<IReminderRecipientLog>(
  {
    job: { type: String, required: true },
    monthKey: { type: String, required: true },
    userId: { type: Schema.Types.ObjectId, ref: 'AppUser', required: true },
    status: {
      type: String,
      enum: ['claimed', 'sent', 'failed', 'unknown'],
      required: true,
      default: 'claimed',
    },
    attempts: { type: Number, required: true, default: 0 },
    claimedAt: { type: Date },
    sentAt: { type: Date },
    lastError: { type: String },
  },
  { timestamps: true }
);

// One record per recipient per job per month — the DB-level guard that lets
// concurrent claims dedupe.
ReminderRecipientLogSchema.index({ job: 1, monthKey: 1, userId: 1 }, { unique: true });

// Retention: expire a recipient's per-month record ~13 months after it is
// written. The reminder is monthly, so a year-plus window is long enough to
// dedupe and audit a run while honouring the data-minimisation commitment in
// the privacy policy — we keep no per-user send record indefinitely.
ReminderRecipientLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: 60 * 60 * 24 * 400 });

const ReminderRecipientLog =
  mongoose.models.ReminderRecipientLog ||
  mongoose.model<IReminderRecipientLog>('ReminderRecipientLog', ReminderRecipientLogSchema);

export default ReminderRecipientLog;
