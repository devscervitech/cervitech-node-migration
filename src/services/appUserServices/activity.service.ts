import mongoose from 'mongoose';
import AppUser from '../../models/AppUser';
import { logger } from '../../utils/logger';

/**
 * Minimum gap between two lastSeenAt writes for the same user. The reminder
 * job's cutoff is 30 days, so hour-level precision is plenty, and the throttle
 * keeps the stamp to at most one small write per user per hour.
 */
export const LAST_SEEN_STAMP_INTERVAL_MS = 60 * 60 * 1000;

/** True when a stored lastSeenAt is missing or older than the stamp interval. */
export function isLastSeenStale(lastSeenAt: unknown, now: Date = new Date()): boolean {
  if (!(lastSeenAt instanceof Date) || Number.isNaN(lastSeenAt.getTime())) return true;
  return now.getTime() - lastSeenAt.getTime() >= LAST_SEEN_STAMP_INTERVAL_MS;
}

/**
 * Record that an app user is active now: stamp lastSeenAt and clear the
 * dormancy-reminder counter (a returning user starts fresh). Called by
 * authenticateJWT for every authenticated app-user request whose stored
 * lastSeenAt is stale, so sessions restored from a stored token — which never
 * call /auth/login — still count as activity.
 *
 * Fire-and-forget by contract: it never throws and never delays the request.
 * The filter repeats the staleness check so concurrent requests write at most
 * once per interval. Skipped when MongoDB is not connected (startup, shutdown).
 */
export async function recordAppUserActivity(userId: string, now: Date = new Date()): Promise<void> {
  if (mongoose.connection.readyState !== 1) return;
  const threshold = new Date(now.getTime() - LAST_SEEN_STAMP_INTERVAL_MS);
  try {
    await AppUser.updateOne(
      {
        _id: userId,
        $or: [{ lastSeenAt: { $lt: threshold } }, { lastSeenAt: { $exists: false } }, { lastSeenAt: null }],
      },
      { $set: { lastSeenAt: now, reminderEmailCount: 0 } }
    );
  } catch (error) {
    logger.warn('Recording app-user activity failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
