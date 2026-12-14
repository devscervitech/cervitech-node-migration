/**
 * NECK-01 read-only dry run: lists neck-angle records that look like retry
 * duplicates, without changing anything.
 *
 * Before POST /neck-angle/records/batch accepted a clientRecordId, a retried
 * batch whose first response was lost was stored a second time. The reported
 * signature of such a duplicate is two or more NeckAngleRecord documents with
 * the same appUserId and the same dateTimeRecorded to the millisecond.
 *
 * For each group this prints every record's _id, counter, angle, cranium
 * vertebral angle, clientRecordId, context and insertion time (from the
 * ObjectId), the record a cleanup would keep, and the embedded copies in
 * AppUser.neckAngleRecords at the same timestamp. A group whose records
 * disagree on angle or carry different clientRecordIds is marked for manual
 * review rather than as a retry duplicate.
 *
 * It issues only read queries (two aggregations) and connects with Mongoose's
 * automatic collection and index creation disabled. It prints internal record
 * and user IDs, which the review needs, but no names, email addresses or
 * connection details; any stored value outside a plain character set is
 * withheld and only its length shown. It deletes nothing: a cleanup is a
 * separate, separately approved change.
 *
 * Run with the intended environment loaded:
 *   npx dotenv -e .env.dev -- npx tsx scripts/audit-neck-angle-duplicates.ts
 * Detail is printed for the first 50 groups; pass --limit=N to change that.
 */

import mongoose from 'mongoose';
import AppUser from '../src/models/AppUser';
import { NeckAngleRecordModel } from '../src/models/NeckAngleRecord';
import { APP_DATABASE_NAME, connectDatabase, readMongoUri } from '../src/config/database';

const DEFAULT_DETAIL_LIMIT = 50;
const LIMIT_ARG_PREFIX = '--limit=';
const OBJECT_ID = /^[0-9a-f]{24}$/i;
const DISPLAYABLE = /^[A-Za-z0-9 _.:-]{1,128}$/;

type StoredRecord = {
  _id?: unknown;
  counter?: unknown;
  angle?: unknown;
  craniumVertebralAngle?: unknown;
  clientRecordId?: unknown;
  context?: unknown;
};

type DuplicateGroup = {
  _id: { appUserId?: unknown; dateTimeRecorded?: unknown };
  count: number;
  records: StoredRecord[];
};

type EmbeddedCopy = { appUserId?: unknown; dateTimeRecorded?: unknown; recordId?: unknown };

/** --limit=N (a positive integer), or the default. Null if malformed. */
function detailLimit(argv: string[]): number | null {
  const values = argv.filter((arg) => arg.startsWith(LIMIT_ARG_PREFIX));
  if (values.length === 0) return DEFAULT_DETAIL_LIMIT;
  const raw = values[values.length - 1].slice(LIMIT_ARG_PREFIX.length);
  return /^[1-9]\d{0,5}$/.test(raw) ? Number(raw) : null;
}

/** A stored value as printable text; anything unexpected is withheld. */
function display(value: unknown): string {
  if (value === undefined || value === null) return '<none>';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '<withheld non-finite number>';
  if (typeof value === 'string') {
    return DISPLAYABLE.test(value) ? JSON.stringify(value) : `<withheld ${value.length}-character value>`;
  }
  return `<withheld non-string value (${typeof value})>`;
}

function displayId(value: unknown): string {
  const text = value === undefined || value === null ? '' : String(value);
  return OBJECT_ID.test(text) ? text : display(value);
}

function validDate(value: unknown): Date | null {
  return value instanceof Date && !Number.isNaN(value.getTime()) ? value : null;
}

/** Insertion time, from the ObjectId's timestamp. */
function insertedAt(id: unknown): Date | null {
  const text = id === undefined || id === null ? '' : String(id);
  if (!OBJECT_ID.test(text)) return null;
  return new Date(parseInt(text.slice(0, 8), 16) * 1000);
}

/** Earliest-inserted first (ObjectIds sort by creation), then lowest counter. */
function retentionOrder(a: StoredRecord, b: StoredRecord): number {
  const idA = String(a._id ?? '');
  const idB = String(b._id ?? '');
  if (idA !== idB) return idA < idB ? -1 : 1;
  const counterA = typeof a.counter === 'number' ? a.counter : Infinity;
  const counterB = typeof b.counter === 'number' ? b.counter : Infinity;
  return counterA - counterB;
}

/** Why a group cannot be treated as a plain retry duplicate, or null if it can. */
function manualReviewReason(records: StoredRecord[]): string | null {
  const distinct = (pick: (r: StoredRecord) => unknown) => new Set(records.map((r) => JSON.stringify(pick(r)))).size;
  if (distinct((r) => r.angle) > 1) return 'angles differ';
  if (distinct((r) => r.craniumVertebralAngle) > 1) return 'cranium vertebral angles differ';
  const clientIds = new Set(records.map((r) => r.clientRecordId).filter((id) => typeof id === 'string'));
  if (clientIds.size > 1) return 'different clientRecordIds';
  return null;
}

function safeErrorCategory(error: unknown): string {
  if (typeof error !== 'object' || error === null) return 'UnknownError';
  const { name, code } = error as { name?: unknown; code?: unknown };
  const parts: string[] = [];
  if (typeof name === 'string') parts.push(name);
  if (typeof code === 'string' || typeof code === 'number') parts.push(`code=${code}`);
  return parts.length > 0 ? parts.join(', ') : 'UnknownError';
}

async function main() {
  const limit = detailLimit(process.argv.slice(2));
  if (limit === null) {
    console.error('--limit must be a positive integer, e.g. --limit=200. No connection was attempted.');
    process.exitCode = 1;
    return;
  }

  // Same validation as API startup (trimmed, mongodb:// or mongodb+srv://).
  const { uri: mongoUri, error: uriError } = readMongoUri();
  if (uriError !== null) {
    console.error(`${uriError} No connection was attempted.`);
    process.exitCode = 1;
    return;
  }

  try {
    console.log(`Target database: ${APP_DATABASE_NAME}`);
    await connectDatabase(mongoUri, { autoCreateCollectionsAndIndexes: false });
    console.log(`Neck-angle duplicate audit (read-only dry run) of database ${APP_DATABASE_NAME}`);
    console.log('Duplicate rule: same appUserId and same dateTimeRecorded to the millisecond.');

    const groups = await NeckAngleRecordModel.aggregate<DuplicateGroup>([
      {
        $group: {
          _id: { appUserId: '$appUserId', dateTimeRecorded: '$dateTimeRecorded' },
          count: { $sum: 1 },
          records: {
            $push: {
              _id: '$_id',
              counter: '$counter',
              angle: '$angle',
              craniumVertebralAngle: '$craniumVertebralAngle',
              clientRecordId: '$clientRecordId',
              context: '$context',
            },
          },
        },
      },
      { $match: { count: { $gt: 1 } } },
      { $sort: { '_id.dateTimeRecorded': 1, '_id.appUserId': 1 } },
    ]);

    const extraRecords = groups.reduce((sum, group) => sum + group.count - 1, 0);
    const users = new Set(groups.map((group) => String(group._id.appUserId)));
    const reviewGroups = groups.filter((group) => manualReviewReason(group.records) !== null).length;
    console.log(
      `Duplicate groups: ${groups.length}; records a cleanup would remove: ${extraRecords}; ` +
        `users affected: ${users.size}; groups needing manual review: ${reviewGroups}`
    );
    if (groups.length === 0) {
      console.log('Audit complete: no duplicates found. Only read queries were issued; nothing was changed.');
      return;
    }

    const shown = groups.slice(0, limit);
    const userObjectIds = [...new Set(shown.map((group) => String(group._id.appUserId)))]
      .filter((id) => OBJECT_ID.test(id))
      .map((id) => new mongoose.Types.ObjectId(id));
    const dates = shown.map((group) => validDate(group._id.dateTimeRecorded)).filter((d): d is Date => d !== null);

    const embedded = await AppUser.aggregate<EmbeddedCopy>([
      { $match: { _id: { $in: userObjectIds } } },
      { $unwind: '$neckAngleRecords' },
      { $match: { 'neckAngleRecords.dateTimeRecorded': { $in: dates } } },
      {
        $project: {
          _id: 0,
          appUserId: { $toString: '$_id' },
          dateTimeRecorded: '$neckAngleRecords.dateTimeRecorded',
          recordId: '$neckAngleRecords._id',
        },
      },
    ]);
    const embeddedByGroup = new Map<string, string[]>();
    for (const copy of embedded) {
      const at = validDate(copy.dateTimeRecorded);
      if (!at) continue;
      const key = `${String(copy.appUserId)}|${at.toISOString()}`;
      embeddedByGroup.set(key, [...(embeddedByGroup.get(key) ?? []), String(copy.recordId)]);
    }

    shown.forEach((group, index) => {
      const at = validDate(group._id.dateTimeRecorded);
      const atText = at ? at.toISOString() : '<invalid date>';
      const reason = manualReviewReason(group.records);
      console.log(
        `Group ${index + 1}: appUserId ${displayId(group._id.appUserId)}, dateTimeRecorded ${atText}, ` +
          `${group.count} records, ${reason === null ? 'retry duplicate' : `MANUAL REVIEW (${reason})`}`
      );

      const ordered = [...group.records].sort(retentionOrder);
      const standaloneIds = new Set(ordered.map((record) => String(record._id)));
      ordered.forEach((record, position) => {
        const inserted = insertedAt(record._id);
        console.log(
          `  ${position === 0 ? 'keep  ' : 'remove'} _id=${displayId(record._id)} counter=${display(record.counter)} ` +
            `angle=${display(record.angle)} craniumVertebralAngle=${display(record.craniumVertebralAngle)} ` +
            `clientRecordId=${display(record.clientRecordId)} context=${display(record.context)} ` +
            `insertedAt=${inserted ? inserted.toISOString() : 'n/a'}`
        );
      });

      const copies = at ? (embeddedByGroup.get(`${String(group._id.appUserId)}|${at.toISOString()}`) ?? []) : [];
      const describedCopies = copies.map(
        (id) => `${displayId(id)}${standaloneIds.has(id) ? '' : ' (no matching standalone record)'}`
      );
      console.log(
        `  Embedded AppUser copies at this timestamp: ${copies.length}` +
          (copies.length > 0 ? ` [${describedCopies.join(', ')}]` : '')
      );
    });

    if (groups.length > shown.length) {
      console.log(`Detail shown for ${shown.length} of ${groups.length} groups; pass --limit=N to see more.`);
    }
    console.log(
      'Retention rule: keep the earliest-inserted record in each group (lowest counter on a tie); ' +
        'a cleanup would also remove the embedded AppUser copies of the removed records. ' +
        'Groups marked MANUAL REVIEW are not retry duplicates by these fields and would be left alone.'
    );
    console.log('Audit complete: only read queries were issued; nothing was changed.');
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error: unknown) => {
  console.error(
    `Neck-angle duplicate audit failed (${safeErrorCategory(error)}). The URI and raw error message were not logged.`
  );
  process.exitCode = 1;
});
