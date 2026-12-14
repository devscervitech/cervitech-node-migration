import cron from 'node-cron';
import AppUser from '../models/AppUser';
import { PushNotificationDriver } from '../services/pushNotificationDriver';
import { POSTURE_SAMPLE_REQUEST_TYPE } from '../types/pushNotificationModel.types';
import { isIanaTimeZone, localMinutesOfDay } from '../utils/timezone';
import { logger } from '../utils/logger';

const HOUR_MS = 60 * 60 * 1000;

/** Local daytime during which wake requests are sent: 08:00 inclusive to 22:00 exclusive. */
export const POSTURE_WAKE_WINDOW = { startMinutes: 8 * 60, endMinutes: 22 * 60 } as const;

/**
 * Who may be woken: monitoring explicitly on, push notifications allowed, an
 * Expo token on file and an account that is not soft-deleted. Applied both
 * when listing users and again inside each user's atomic slot claim, so a
 * change between the two (opting out, logging out) is respected.
 */
const ELIGIBLE = {
  postureMonitoringEnabled: true,
  allowPushNotifications: true,
  deleted: { $ne: true },
  fcmToken: { $regex: /^ExponentPushToken\[/ },
} as const;

export interface PostureWakeRunResult {
  /** Eligible users whose local time is inside the wake window. */
  inWindow: number;
  /** Users this process claimed the current slot for. */
  claimed: number;
  /** Wake requests Expo accepted. */
  accepted: number;
}

/** Start of the UTC hour containing `now`: the slot a wake request is claimed for. */
export function wakeSlotStart(now: Date): Date {
  return new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS);
}

export function isWithinWakeWindow(now: Date, timeZone: string): boolean {
  const minutes = localMinutesOfDay(now, timeZone);
  return minutes >= POSTURE_WAKE_WINDOW.startMinutes && minutes < POSTURE_WAKE_WINDOW.endMinutes;
}

/**
 * PUSH-01: one pass of the hourly posture wake-up. For each user who opted in
 * to monitoring and whose local time is between 08:00 and 22:00, sends one
 * data-only push asking the app to take a posture reading.
 *
 * Every API instance runs this at the top of the hour. Each user is claimed
 * for the current hour slot with an atomic conditional update of
 * lastPostureWakeSlotAt, so only one instance sends to a user per slot. That
 * update re-checks eligibility, the token and the timezone the window check
 * used, so a change made after the candidate query cancels the wake. The
 * claim comes before the send: a failed or ambiguous send is not retried, and
 * the user is simply woken again next hour (at most once per slot).
 *
 * Readings the app takes arrive later through POST /neck-angle/records/batch;
 * a missing or late reading is not treated as an error here.
 */
export async function runPostureWakeRequests(now: Date = new Date()): Promise<PostureWakeRunResult> {
  const slot = wakeSlotStart(now);
  const candidates = await AppUser.find({ ...ELIGIBLE, timezone: { $type: 'string' } })
    .select('_id fcmToken timezone')
    .lean<Array<{ _id: unknown; fcmToken: string; timezone?: unknown }>>();

  const inWindow = candidates.filter(
    (user) => isIanaTimeZone(user.timezone) && isWithinWakeWindow(now, user.timezone)
  );

  const claimed: typeof inWindow = [];
  for (const user of inWindow) {
    const result = await AppUser.updateOne(
      {
        _id: user._id,
        ...ELIGIBLE,
        // The token the request is about to go to, not one set since.
        fcmToken: user.fcmToken,
        // The timezone the 08:00–22:00 check above used. If the user changed
        // it since the candidate query, the claim matches nothing and no wake
        // is sent; the next hourly run evaluates the new timezone.
        timezone: user.timezone,
        $or: [{ lastPostureWakeSlotAt: null }, { lastPostureWakeSlotAt: { $lt: slot } }],
      },
      { $set: { lastPostureWakeSlotAt: slot } }
    );
    if (result.modifiedCount === 1) claimed.push(user);
  }

  if (claimed.length === 0) return { inWindow: inWindow.length, claimed: 0, accepted: 0 };

  const results = await PushNotificationDriver.sendDataOnlyBatch(
    claimed.map((user) => ({ to: user.fcmToken, data: { type: POSTURE_SAMPLE_REQUEST_TYPE } }))
  );
  return {
    inWindow: inWindow.length,
    claimed: claimed.length,
    accepted: results.delivered.filter(Boolean).length,
  };
}

/** Hourly, on the hour (UTC). Set POSTURE_WAKE_JOB_ENABLED=false to turn it off. */
export const startPostureWakeJob = () => {
  if (process.env.POSTURE_WAKE_JOB_ENABLED === 'false') {
    logger.info('Posture wake job disabled (POSTURE_WAKE_JOB_ENABLED=false).');
    return;
  }
  cron.schedule(
    '0 * * * *',
    async () => {
      try {
        const result = await runPostureWakeRequests();
        logger.info(
          `Posture wake job: ${result.inWindow} in window, ${result.claimed} claimed, ${result.accepted} accepted by Expo.`
        );
      } catch (err: any) {
        logger.error(`Error in posture wake job: ${err.message}`);
      }
    },
    { timezone: 'UTC' }
  );
};
