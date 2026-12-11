/**
 * Backfill AppUser.lastSeenAt from each account's real activity.
 *
 * Why: the monthly reminder now measures inactivity by lastSeenAt, which the
 * API stamps on authenticated requests. Existing accounts have no lastSeenAt,
 * and the reminder query does not email an account without one, so until this
 * runs those accounts get no reminder. Giving each one a lastSeenAt from its
 * activity evidence fixes that without classing anyone inactive by mistake.
 * The evidence is the newest of: last login, registration, newest neck-angle
 * reading (collection and legacy embedded array), newest goal set.
 *
 * Uses `$max`, so a run can only move lastSeenAt forward. It never overwrites a
 * newer stamp written by live traffic, and re-running is safe: a second run
 * reports 0 to update.
 *
 * Accounts with no evidence at all keep no lastSeenAt and are not emailed. The
 * dry run reports how many there are.
 *
 * Dry run by default; pass --apply to write. Prints counts only, never an
 * email address, username or account identifier.
 *
 * Usage:
 *   npx dotenv -e .env.prod -- npx tsx scripts/backfill-app-user-last-seen.ts
 *   npx dotenv -e .env.prod -- npx tsx scripts/backfill-app-user-last-seen.ts --apply
 *
 * Run it before the next scheduled reminder (default the 14th, 09:00 UTC).
 */

import mongoose from 'mongoose';
import AppUser from '../src/models/AppUser';
import { NeckAngleRecordModel } from '../src/models/NeckAngleRecord';
import { Goal } from '../src/models/Goal';
import { APP_DATABASE_NAME, connectDatabase, readMongoUri } from '../src/config/database';
import { latestActivity, latestByUser } from './lib/lastSeenEvidence';

/** Must match INACTIVE_DAYS in src/jobs/monthlyReminder.job.ts. */
const INACTIVE_DAYS = 30;
const BATCH_SIZE = 500;

type UserActivityRow = {
  _id: unknown;
  lastLoginDateTime?: unknown;
  dateRegistered?: unknown;
  lastSeenAt?: unknown;
  embeddedLast?: unknown;
};

async function main() {
  const { uri: mongoUri, error: uriError } = readMongoUri();
  if (uriError !== null) {
    console.error(`${uriError} Load the intended environment before running this backfill. No connection was attempted.`);
    process.exitCode = 1;
    return;
  }

  const apply = process.argv.includes('--apply');
  const now = new Date();
  const cutoff = new Date(now.getTime() - INACTIVE_DAYS * 24 * 60 * 60 * 1000);

  try {
    console.log(`Target database: ${APP_DATABASE_NAME}`);
    // --apply keeps the default connection behaviour; a dry run must not
    // create collections or indexes.
    await connectDatabase(mongoUri, { autoCreateCollectionsAndIndexes: apply });

    const [readingRows, goalRows, users] = await Promise.all([
      NeckAngleRecordModel.aggregate<{ _id: unknown; last: unknown }>([
        { $group: { _id: '$appUserId', last: { $max: '$dateTimeRecorded' } } },
      ]),
      Goal.aggregate<{ _id: unknown; last: unknown }>([
        { $group: { _id: '$appUserId', last: { $max: '$dateSet' } } },
      ]),
      AppUser.aggregate<UserActivityRow>([
        {
          $project: {
            lastLoginDateTime: 1,
            dateRegistered: 1,
            lastSeenAt: 1,
            embeddedLast: { $max: '$neckAngleRecords.dateTimeRecorded' },
          },
        },
      ]),
    ]);

    const lastReading = latestByUser(readingRows);
    const lastGoal = latestByUser(goalRows);

    let noEvidence = 0;
    let upToDate = 0;
    let inactiveAfter = 0;
    let wronglyDormantByLogin = 0;
    const updates: { updateOne: { filter: { _id: unknown }; update: { $max: { lastSeenAt: Date } } } }[] = [];

    for (const user of users) {
      const id = String(user._id);
      const evidence = latestActivity(
        [user.lastSeenAt, user.lastLoginDateTime, user.dateRegistered, user.embeddedLast, lastReading.get(id), lastGoal.get(id)],
        now
      );
      if (evidence === null) {
        noEvidence++;
        continue;
      }

      if (evidence < cutoff) inactiveAfter++;
      // Accounts the old query would have emailed (stale or missing login)
      // whose activity shows they are not actually inactive.
      const login = user.lastLoginDateTime instanceof Date ? user.lastLoginDateTime : null;
      if ((login === null || login < cutoff) && evidence >= cutoff) wronglyDormantByLogin++;

      const current = user.lastSeenAt instanceof Date ? user.lastSeenAt : null;
      if (current !== null && current.getTime() >= evidence.getTime()) {
        upToDate++;
        continue;
      }
      updates.push({ updateOne: { filter: { _id: user._id }, update: { $max: { lastSeenAt: evidence } } } });
    }

    console.log(`Mode: ${apply ? 'APPLY' : 'DRY RUN'}`);
    console.log(`AppUser records total: ${users.length}`);
    console.log(`lastSeenAt to set or raise: ${updates.length}`);
    console.log(`lastSeenAt already current: ${upToDate}`);
    console.log(`No activity evidence (left unset; not emailed): ${noEvidence}`);
    console.log(`Inactive ${INACTIVE_DAYS}+ days by activity after backfill: ${inactiveAfter}`);
    console.log(`Stale or missing login but active in the last ${INACTIVE_DAYS} days (no longer emailed): ${wronglyDormantByLogin}`);

    if (updates.length === 0) {
      console.log('Nothing to backfill. Every account with activity evidence already has a current lastSeenAt.');
      return;
    }

    if (!apply) {
      console.log(`Dry run only. Re-run with --apply to write lastSeenAt on the ${updates.length} record(s) above.`);
      return;
    }

    let matched = 0;
    let modified = 0;
    for (let i = 0; i < updates.length; i += BATCH_SIZE) {
      const result = await AppUser.bulkWrite(updates.slice(i, i + BATCH_SIZE), { ordered: false });
      matched += result.matchedCount;
      modified += result.modifiedCount;
    }
    console.log(`Matched ${matched}, modified ${modified}.`);
    console.log('Backfill complete. Only lastSeenAt was written, and only ever moved forward ($max).');
  } finally {
    await mongoose.disconnect();
  }
}

main().catch(() => {
  console.error('AppUser lastSeenAt backfill failed. Check database connectivity. The URI and raw error message were not logged.');
  process.exitCode = 1;
});
