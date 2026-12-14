import mongoose, { Schema, Document } from 'mongoose';

export type JobRunStatus = 'running' | 'completed' | 'failed';

export interface IJobRun extends Document {
  job: string;
  monthKey: string;
  status: JobRunStatus;
  startedAt: Date;
  completedAt?: Date;
  durationMs?: number;
  totalFound?: number;
  sent?: number;
  failed?: number;
  errorSummary?: string;
  attempt?: number;
  recipientTracking?: boolean;
  heartbeatAt?: Date;
}

const JobRunSchema: Schema = new Schema<IJobRun>(
  {
    job: { type: String, required: true },
    monthKey: { type: String, required: true },
    status: {
      type: String,
      enum: ['running', 'completed', 'failed'],
      required: true,
      default: 'running',
    },
    startedAt: { type: Date, required: true },
    completedAt: { type: Date },
    durationMs: { type: Number },
    totalFound: { type: Number },
    sent: { type: Number },
    failed: { type: Number },
    errorSummary: { type: String },
    // Retry counter: 1 on the first run of the month, incremented each time the
    // month's record is reclaimed in place for a resume.
    attempt: { type: Number, default: 1 },
    // True only on records written by the fixed code that tracks per-recipient
    // sends. Pre-fix records default to false so they are never auto-resumed.
    recipientTracking: { type: Boolean, default: false },
    // Liveness marker refreshed while the recipient loop runs. Abandonment is
    // judged from this (falling back to startedAt on pre-fix records), so a long
    // but healthy batch is never mistaken for a dead one and taken over mid-run.
    heartbeatAt: { type: Date },
  },
  { timestamps: true }
);

// One record per job per month — the DB-level guard against duplicate runs.
JobRunSchema.index({ job: 1, monthKey: 1 }, { unique: true });

const JobRun = mongoose.models.JobRun || mongoose.model<IJobRun>('JobRun', JobRunSchema);

export default JobRun;