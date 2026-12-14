/**
 * B17: trim and lowercase every stored AppUser username and email.
 *
 * Why: accounts created before signup normalized usernames were stored with
 * stray whitespace or capitals (for example "name "). Login and the username
 * availability check normalize their input and match exactly, so those
 * accounts could not sign in by username, and their names were reported as
 * free. The AppUser model now trims and lowercases both fields on every
 * Mongoose write; this migration fixes the rows written before that.
 *
 * Dry run by default. Prints counts only, never a username, email address,
 * account id, raw MongoDB error or duplicate-key value.
 *
 * Usage:
 *   npx dotenv -e .env.staging -- npm run migrate:app-user-identities
 *   npx dotenv -e .env.staging -- npm run migrate:app-user-identities -- --apply --confirm-api-writes-stopped
 *
 * APPLY REQUIRES A MAINTENANCE WINDOW WITH API WRITES STOPPED. Signup and
 * PUT /users/me can otherwise claim a normalized name between the scan and
 * the write. `--apply` is refused without `--confirm-api-writes-stopped`.
 * Deploy the B17 API code in the same window, before this runs, so no new
 * unnormalized values are written afterwards.
 *
 * Safety rules:
 *   - Uses the API's database (src/config/database.ts) with Mongoose's
 *     automatic collection and index creation disabled in BOTH modes, so
 *     connecting never builds or alters an index.
 *   - Reads and writes through the driver collection. Mongoose setters would
 *     rewrite a filter on a legacy value and never match the stored row.
 *   - Scans every row, deleted accounts included, and normalizes in Node with
 *     JavaScript trim() and toLowerCase(), the same as the model setters.
 *   - Refuses to apply (writes nothing) while any of these remain: normalized
 *     username or email collisions; missing, non-string or empty values;
 *     usernames that fail the signup rule after normalization; usernames equal
 *     to another account's email; or a unique index on username or email that
 *     is missing, not unique or non-standard. Indexes are only inspected; this
 *     script never creates, drops or rebuilds one.
 *   - Recomputes the plan in the apply run itself, never from an earlier dry
 *     run. Each write matches `_id` AND the exact old value, so a row changed
 *     since the scan is skipped and counted rather than overwritten.
 *   - Re-scans after applying and exits nonzero if anything is left to
 *     normalize, any blocker remains, or any write failed.
 *
 * Safe to re-run: normalized rows produce no updates.
 */

import mongoose from 'mongoose';
import AppUser from '../src/models/AppUser';
import { APP_DATABASE_NAME, connectDatabase, readMongoUri } from '../src/config/database';
import {
  IdentityCollection,
  applyIdentityChanges,
  assessIdentityIndexes,
  buildIdentityPlan,
  formatIdentityReport,
  indexBlockers,
  planBlockers,
  readIdentityRows,
  readIndexes,
} from './lib/appUserIdentityNormalization';

const CONFIRM_FLAG = '--confirm-api-writes-stopped';

async function inspect(collection: IdentityCollection) {
  const [rows, indexes] = await Promise.all([readIdentityRows(collection), readIndexes(collection)]);
  const plan = buildIdentityPlan(rows);
  const assessment = assessIdentityIndexes(indexes);
  return {
    plan,
    assessment,
    blockers: [...planBlockers(plan), ...indexBlockers(assessment)],
  };
}

async function main() {
  const apply = process.argv.includes('--apply');
  const confirmed = process.argv.includes(CONFIRM_FLAG);

  const { uri: mongoUri, error: uriError } = readMongoUri();
  if (uriError !== null) {
    console.error(`${uriError} Load the intended environment before running this migration. No connection was attempted.`);
    process.exitCode = 1;
    return;
  }

  if (apply && !confirmed) {
    console.error(
      `--apply requires a maintenance window with API writes stopped. Stop the API, then re-run with --apply ${CONFIRM_FLAG}. No connection was attempted.`
    );
    process.exitCode = 1;
    return;
  }

  try {
    console.log(`Target database: ${APP_DATABASE_NAME}`);
    // Both modes: connecting must never create a collection or build an index.
    await connectDatabase(mongoUri, { autoCreateCollectionsAndIndexes: false });
    const collection = AppUser.collection as unknown as IdentityCollection;

    console.log(`Mode: ${apply ? 'APPLY' : 'DRY RUN'}`);
    const { plan, assessment, blockers } = await inspect(collection);
    for (const line of formatIdentityReport(plan, assessment)) console.log(line);

    if (plan.total === 0) {
      console.error(
        `No AppUser records were found in ${APP_DATABASE_NAME}. Check that MONGODB_URI points at the intended environment. Nothing was written.`
      );
      process.exitCode = 1;
      return;
    }

    if (blockers.length > 0) {
      console.error(apply ? 'Apply refused. Nothing was written. Resolve first:' : 'Apply would be refused. Resolve first:');
      for (const reason of blockers) console.error(`  - ${reason}`);
      process.exitCode = 1;
      return;
    }

    if (plan.changes.length === 0) {
      console.log('Nothing to normalize. Every username and email is already trimmed and lowercased.');
      return;
    }

    if (!apply) {
      console.log(
        `Dry run only. In a maintenance window with API writes stopped, re-run with --apply ${CONFIRM_FLAG} to write the ${plan.changes.length} field update(s) above.`
      );
      return;
    }

    const result = await applyIdentityChanges(collection, plan.changes);
    console.log(
      `Attempted ${result.attempted}, modified ${result.modified}, changed since scan (skipped) ${result.concurrentChanges}, duplicate-key failures ${result.duplicateKeyFailures}, other failures ${result.otherFailures}.`
    );

    const audit = await inspect(collection);
    console.log(
      `Post-apply audit: ${audit.plan.changes.length} field(s) still need normalization; ${audit.blockers.length} blocking issue(s).`
    );
    for (const reason of audit.blockers) console.error(`  - ${reason}`);

    const failures = result.concurrentChanges + result.duplicateKeyFailures + result.otherFailures;
    if (audit.plan.changes.length > 0 || audit.blockers.length > 0 || failures > 0) {
      console.error('Migration incomplete. Re-run the dry run to review the remaining counts.');
      process.exitCode = 1;
      return;
    }
    console.log('Migration complete. Every username and email is trimmed and lowercased.');
  } finally {
    await mongoose.disconnect();
  }
}

main().catch(() => {
  console.error(
    'AppUser username/email migration failed. The URI and raw error were not logged. Re-run the dry run to see the current state.'
  );
  process.exitCode = 1;
});
