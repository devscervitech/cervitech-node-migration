import { Schema, Document, Types } from 'mongoose';
import mongoose from 'mongoose';

/** `source` of reports written by the scheduled goal-cycle summary job. */
export const GOAL_CYCLE_SUMMARY_SOURCE = 'goal-cycle-summary';

/**
 * PUSH-01: name of the unique index that lets only one process conclude a
 * given goal cycle. Duplicate-key errors are matched against this name.
 */
export const GOAL_CYCLE_CLAIM_INDEX_NAME = 'goalId_dateOfConcludedCycle_summary_unique';

export interface IGoalCycleCompletionReport extends Document {
  actualAverageNeckAngle: number;
  complianceInPercentage: number;
  dateOfConcludedCycle: Date;
  goalId?: Types.ObjectId;
  /** GOAL_CYCLE_SUMMARY_SOURCE on reports the scheduled job writes; absent on older reports. */
  source?: string;
}

export const GoalCycleCompletionReportSchema = new Schema<IGoalCycleCompletionReport>({
  actualAverageNeckAngle: { type: Number, required: true },
  complianceInPercentage: { type: Number, required: true },
  dateOfConcludedCycle: { type: Date, required: true },
  goalId: { type: Schema.Types.ObjectId, ref: 'Goal' },
  source: { type: String },
});

GoalCycleCompletionReportSchema.index({ goalId: 1, dateOfConcludedCycle: -1, _id: -1 });

/**
 * PUSH-01 claim: at most one scheduled-job report per (goal, exact cycle
 * boundary). Inserting the report is the claim, so the in-app scorecard and
 * the right to send its push are won together, by one process. The partial
 * filter covers only job-written reports: older reports (which may include
 * duplicates from before this index) and reports from other code paths are
 * not indexed, so the index builds on existing data. Built at startup by
 * src/server.ts.
 */
GoalCycleCompletionReportSchema.index(
  { goalId: 1, dateOfConcludedCycle: 1 },
  {
    name: GOAL_CYCLE_CLAIM_INDEX_NAME,
    unique: true,
    partialFilterExpression: { source: GOAL_CYCLE_SUMMARY_SOURCE },
  }
);

export const GoalCycleCompletionReport = mongoose.model<IGoalCycleCompletionReport>(
  'GoalCycleCompletionReport',
  GoalCycleCompletionReportSchema
);
