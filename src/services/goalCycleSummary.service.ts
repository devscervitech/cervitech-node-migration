import AppUser from '../models/AppUser';
import { Goal } from '../models/Goal';
import { NeckAngleRecordModel } from '../models/NeckAngleRecord';
import {
  GOAL_CYCLE_CLAIM_INDEX_NAME,
  GOAL_CYCLE_SUMMARY_SOURCE,
  GoalCycleCompletionReport,
} from '../models/GoalCycleCompletionReport';
import { isDuplicateKeyErrorForIndex } from '../utils/mongoDuplicateKey';
import { GOAL_FREQUENCY } from '../enums/goalFrequency';
import { PushNotificationDriver } from './pushNotificationDriver';
import { logger } from '../utils/logger';
import { getLatestGoal } from './goalLookup.service';
import {
  CycleFrequency,
  advanceCycleEndsAt,
  buildGoalCyclePushPayload,
  computeCompliance,
  computeCycleWindow,
  computeFirstCycleEndsAt,
  cycleDurationMs,
  isSupportedFrequency,
} from './goalCycle';

/**
 * Most recent concluded-cycle boundary at or before `now`, used to bring
 * legacy goals (no `nextCycleEndsAt`) up to speed without reporting on
 * every historical cycle.
 */
function mostRecentConcludedEnd(
  now: Date,
  firstCycleEndsAt: Date,
  frequency: CycleFrequency
): Date {
  const duration = cycleDurationMs(frequency);
  const elapsedCycles = Math.max(
    0,
    Math.floor((now.getTime() - firstCycleEndsAt.getTime()) / duration)
  );
  return new Date(firstCycleEndsAt.getTime() + elapsedCycles * duration);
}

/** True only for a duplicate on the per-cycle claim index; other errors still fail. */
export function isGoalCycleClaimDuplicateError(error: unknown): boolean {
  return isDuplicateKeyErrorForIndex(error, GOAL_CYCLE_CLAIM_INDEX_NAME, ['goalId', 'dateOfConcludedCycle']);
}

/**
 * Moves the goal's marker past `cycleEndsAt`, but only while it still points
 * at that cycle (or, for a legacy goal, is still unset). A compare-and-set, so
 * concurrent or repeated calls for one cycle advance it exactly once and never
 * move a marker another process has already advanced.
 */
async function advanceCycleMarker(
  goalId: unknown,
  cycleEndsAt: Date,
  frequency: CycleFrequency,
  markerIsStale: boolean
): Promise<void> {
  const filter = markerIsStale
    ? { _id: goalId, nextCycleEndsAt: { $exists: false } }
    : { _id: goalId, nextCycleEndsAt: cycleEndsAt };
  await Goal.updateOne(filter, { $set: { nextCycleEndsAt: advanceCycleEndsAt(cycleEndsAt, frequency) } });
}

/**
 * One pass of the goal-cycle summary: finds goals whose current calendar
 * cycle has concluded, computes the compliance score for that cycle, records
 * it as a GoalCycleCompletionReport, advances the stored cycle marker, and
 * sends the "Your goal report" push to opted-in users with a token.
 *
 * The report is always written (it feeds the app's in-app scorecard); only
 * the push is skipped when the user lacks a token or opted out.
 *
 * PUSH-01, at most one report and at most one push per goal cycle: several
 * API instances run this job at the same moment. Writing the report is an
 * atomic claim on (goal, exact cycle boundary) — see GOAL_CYCLE_CLAIM_INDEX_NAME
 * in the report model — and only the process whose insert succeeds advances
 * the marker and sends. A losing process does nothing but move the marker on.
 * A report already stored for the same goal and exact cycle boundary, with or
 * without that source (reports written before PUSH-01 have none), also
 * concludes the cycle without a new report or push.
 *
 * Failure tradeoff, chosen deliberately: the push is at-most-once, not
 * exactly-once. If a process stops after its report is saved but before the
 * push is sent (crash, deploy, or an Expo request that fails ambiguously,
 * which the driver never resends), that cycle's push is lost: the next run
 * sees the cycle as concluded and does not send. The report itself is never
 * lost, because it is the claim. Exactly-once delivery to Expo and the device
 * is not achievable here: Expo accepting a request is not delivery, and a
 * failed request may still have been accepted.
 *
 * Returns the number of cycles this process concluded.
 */
export async function runGoalCycleSummary(now: Date = new Date()): Promise<number> {
  const supportedFrequencies = [GOAL_FREQUENCY.DAILY, GOAL_FREQUENCY.WEEKLY];
  const withMarker = await Goal.find({
    frequency: { $in: supportedFrequencies },
    nextCycleEndsAt: { $exists: true, $ne: null, $lte: now },
  });
  const withoutMarker = await Goal.find({
    frequency: { $in: supportedFrequencies },
    nextCycleEndsAt: { $exists: false },
  });
  let concluded = 0;

  for (const goal of [...withMarker, ...withoutMarker]) {
    const frequency = goal.frequency;
    if (!isSupportedFrequency(frequency)) continue;

    const user = await AppUser.findById(goal.appUserId);
    if (!user || user.deleted) continue;

    const firstCycleEndsAt = computeFirstCycleEndsAt(goal.dateSet, frequency);
    const cycleEndsAt = goal.nextCycleEndsAt
      ? goal.nextCycleEndsAt
      : mostRecentConcludedEnd(now, firstCycleEndsAt, frequency);
    const markerIsStale = !goal.nextCycleEndsAt;

    try {
      if (user.isGoalOn !== true) {
        if (markerIsStale) {
          await Goal.updateOne({ _id: goal._id }, { $set: { nextCycleEndsAt: cycleEndsAt } });
        }
        continue;
      }

      const newestGoal = await getLatestGoal(String(user._id));
      if (newestGoal && String(newestGoal._id) !== String(goal._id)) {
        if (markerIsStale) {
          await Goal.updateOne({ _id: goal._id }, { $set: { nextCycleEndsAt: cycleEndsAt } });
        }
        continue;
      }

      // A report for this exact cycle may already exist without the claim's
      // `source`: the job before PUSH-01 saved the report before advancing the
      // marker, so a crash in between left the cycle looking due. The claim
      // index only covers job-written reports, so check for any report first.
      // The index still arbitrates concurrent runs of this code (both may pass
      // this check; only one insert succeeds).
      const alreadyReported = await GoalCycleCompletionReport.exists({
        goalId: goal._id,
        dateOfConcludedCycle: cycleEndsAt,
      });
      if (alreadyReported) {
        logger.info(`Goal-cycle summary: report already exists for goal ${goal._id} cycle; skipping.`);
        await advanceCycleMarker(goal._id, cycleEndsAt, frequency, markerIsStale);
        continue;
      }

      const { start, end } = computeCycleWindow(cycleEndsAt, frequency);
      const records = await NeckAngleRecordModel.find({
        appUserId: user._id,
        dateTimeRecorded: { $gte: start, $lt: end },
      });

      const averageNeckAngle =
        records.length > 0
          ? Math.round((records.reduce((sum, r) => sum + r.angle, 0) / records.length) * 10) / 10
          : 0;
      const complianceInPercentage = computeCompliance(
        averageNeckAngle,
        goal.targetedAverageNeckAngle
      );

      // The claim: the unique (goalId, dateOfConcludedCycle) index on
      // job-written reports lets exactly one insert for this cycle succeed.
      const report = new GoalCycleCompletionReport({
        actualAverageNeckAngle: averageNeckAngle,
        complianceInPercentage,
        dateOfConcludedCycle: cycleEndsAt,
        goalId: goal._id,
        source: GOAL_CYCLE_SUMMARY_SOURCE,
      });
      try {
        await report.save();
      } catch (error) {
        if (!isGoalCycleClaimDuplicateError(error)) throw error;
        // Another process (or an earlier run that stopped part-way) already
        // concluded this cycle. Only move the marker on, which also repairs a
        // run that stopped between its report and its marker update; never send.
        logger.info(`Goal-cycle summary: cycle already concluded for goal ${goal._id}; skipping.`);
        await advanceCycleMarker(goal._id, cycleEndsAt, frequency, markerIsStale);
        continue;
      }

      await advanceCycleMarker(goal._id, cycleEndsAt, frequency, markerIsStale);

      if (user.fcmToken && user.allowPushNotifications) {
        const payload = buildGoalCyclePushPayload(complianceInPercentage, frequency);
        payload.to = user.fcmToken;
        await PushNotificationDriver.sendPushNotification(payload);
      }

      concluded++;
    } catch (error: any) {
      logger.error(`Goal-cycle summary failed for goal ${goal._id}: ${error.message}`);
    }
  }

  return concluded;
}
