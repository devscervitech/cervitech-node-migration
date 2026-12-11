import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import JobRun from '../../src/models/JobRun';
import ReminderRecipientLog from '../../src/models/ReminderRecipientLog';
import { claimMonth, monthKeyOf } from '../../src/jobs/monthlyReminder.job';

// A REAL-MongoDB integration test for claimMonth's concurrency and recovery
// guarantees (run-mechanics 2.6, 2.8). It uses the unique (job, monthKey) index
// that the in-memory unit-test fakes only simulate, so it is the thing that
// actually proves "exactly one of N concurrent claims wins" and "an in-place
// reclaim never inserts a second record".
//
// It needs a mongod reachable at the URI below. When that is unavailable (e.g.
// CI without a database) every test skips gracefully instead of hard-failing.

const MONGO_URI = 'mongodb://127.0.0.1:27099';
const DB_NAME = `itest_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

const JOB = 'monthlyReminder';
const ABANDONED_RUN_MS = 2 * 60 * 60 * 1000;
// At/after the default schedule's instant (14th 09:00 UTC) for this month.
const NOW = new Date('2026-08-14T09:00:00Z');
const MONTH = monthKeyOf(NOW);

let mongoReady = false;

beforeAll(async () => {
  try {
    await mongoose.connect(MONGO_URI, { dbName: DB_NAME, serverSelectionTimeoutMS: 3000 });
    // Build the unique (job, monthKey) and recipient indexes so the DB enforces
    // deduplication exactly as production does.
    await JobRun.init();
    await ReminderRecipientLog.init();
    mongoReady = true;
  } catch (error) {
    // Leave mongoReady false; every test skips. Never hard-fail on a missing DB.
    const message = error instanceof Error ? error.message : String(error);
    console.warn(
      `Skipping monthlyReminder integration tests: MongoDB unreachable at ${MONGO_URI} (${message}).`
    );
    try {
      await mongoose.disconnect();
    } catch {
      // ignore
    }
  }
});

afterEach(async () => {
  if (!mongoReady) return;
  // Clear documents between tests while preserving the indexes the next test
  // relies on (dropping the collection would remove the unique index).
  await JobRun.collection.deleteMany({});
  await ReminderRecipientLog.collection.deleteMany({});
});

afterAll(async () => {
  if (!mongoReady) return;
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

/** Insert a JobRun for (JOB, MONTH) with full control over stored fields. */
async function insertRun(doc: Record<string, unknown>): Promise<mongoose.Types.ObjectId> {
  const res = await JobRun.collection.insertOne({ job: JOB, monthKey: MONTH, ...doc });
  return res.insertedId as unknown as mongoose.Types.ObjectId;
}

/** The single raw JobRun document stored for (JOB, MONTH). Fails if not exactly one. */
async function theStoredRun(): Promise<Record<string, any>> {
  const docs = await JobRun.collection.find({ job: JOB, monthKey: MONTH }).toArray();
  expect(docs).toHaveLength(1);
  return docs[0];
}

async function jobRunCount(): Promise<number> {
  return JobRun.collection.countDocuments({ job: JOB, monthKey: MONTH });
}

describe('monthlyReminder claimMonth (real MongoDB)', () => {
  it('concurrent fresh claims: exactly one wins, one record exists', async (ctx) => {
    ctx.skip(!mongoReady, `MongoDB unreachable at ${MONGO_URI}`);

    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => claimMonth(NOW))
    );

    // No claim should reject — losers fall through to a clean skip (null).
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(rejected).toEqual([]);

    const values = results.map((r) => (r.status === 'fulfilled' ? r.value : undefined));
    const winners = values.filter((v) => v != null);
    const losers = values.filter((v) => v == null);

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(7);
    expect(await jobRunCount()).toBe(1);

    const stored = await theStoredRun();
    expect(stored.status).toBe('running');
    expect(stored.attempt).toBe(1);
    expect(stored.recipientTracking).toBe(true);
  });

  it('reclaims a failed month in place: same _id, attempt 2, still one record', async (ctx) => {
    ctx.skip(!mongoReady, `MongoDB unreachable at ${MONGO_URI}`);

    const seededId = await insertRun({
      status: 'failed',
      startedAt: new Date(NOW.getTime() - 60 * 60 * 1000),
      heartbeatAt: new Date(NOW.getTime() - 60 * 60 * 1000),
      recipientTracking: true,
      attempt: 1,
      errorSummary: 'crash',
    });

    const run = await claimMonth(NOW);

    expect(run).not.toBeNull();
    expect(String(run!._id)).toBe(String(seededId));
    expect(run!.status).toBe('running');
    expect(run!.attempt).toBe(2);
    expect(await jobRunCount()).toBe(1);

    const stored = await theStoredRun();
    expect(stored.status).toBe('running');
    expect(stored.attempt).toBe(2);
  });

  it('reclaims a stale-heartbeat running record: same _id, attempt 2, still one record', async (ctx) => {
    ctx.skip(!mongoReady, `MongoDB unreachable at ${MONGO_URI}`);

    const staleHeartbeat = new Date(NOW.getTime() - 3 * 60 * 60 * 1000); // older than 2h
    const seededId = await insertRun({
      status: 'running',
      startedAt: new Date(NOW.getTime() - 4 * 60 * 60 * 1000),
      heartbeatAt: staleHeartbeat,
      recipientTracking: true,
      attempt: 1,
    });

    const run = await claimMonth(NOW);

    expect(run).not.toBeNull();
    expect(String(run!._id)).toBe(String(seededId));
    expect(run!.status).toBe('running');
    expect(run!.attempt).toBe(2);
    expect(await jobRunCount()).toBe(1);
  });

  it('does not reclaim a fresh-heartbeat running record', async (ctx) => {
    ctx.skip(!mongoReady, `MongoDB unreachable at ${MONGO_URI}`);

    await insertRun({
      status: 'running',
      startedAt: NOW,
      heartbeatAt: NOW, // fresh: another instance is actively running
      recipientTracking: true,
      attempt: 1,
    });

    const run = await claimMonth(NOW);

    expect(run).toBeNull();
    const stored = await theStoredRun();
    expect(stored.status).toBe('running');
    expect(stored.attempt).toBe(1);
  });

  it('does not auto-resume a legacy record with recipientTracking unset', async (ctx) => {
    ctx.skip(!mongoReady, `MongoDB unreachable at ${MONGO_URI}`);

    // Insert via the raw driver so recipientTracking is genuinely absent (a
    // pre-fix record), not defaulted by the schema.
    const seededId = await insertRun({
      status: 'failed',
      startedAt: new Date(NOW.getTime() - 60 * 60 * 1000),
      attempt: 1,
    });

    const run = await claimMonth(NOW);

    expect(run).toBeNull();
    const stored = await theStoredRun();
    expect(String(stored._id)).toBe(String(seededId));
    expect(stored.status).toBe('failed');
    expect(stored.attempt).toBe(1);
    expect(stored.recipientTracking).toBeUndefined();
  });

  it('concurrent reclaim of a failed month: exactly one wins, attempt increments by exactly 1', async (ctx) => {
    ctx.skip(!mongoReady, `MongoDB unreachable at ${MONGO_URI}`);

    const seededId = await insertRun({
      status: 'failed',
      startedAt: new Date(NOW.getTime() - 60 * 60 * 1000),
      heartbeatAt: new Date(NOW.getTime() - 60 * 60 * 1000),
      recipientTracking: true,
      attempt: 1,
    });

    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => claimMonth(NOW))
    );

    const rejected = results.filter((r) => r.status === 'rejected');
    expect(rejected).toEqual([]);

    const values = results.map((r) => (r.status === 'fulfilled' ? r.value : undefined));
    const winners = values.filter((v) => v != null);

    expect(winners).toHaveLength(1);
    expect(String(winners[0]!._id)).toBe(String(seededId));
    expect(await jobRunCount()).toBe(1);

    const stored = await theStoredRun();
    expect(stored.status).toBe('running');
    // Incremented by exactly one, regardless of how many reclaimers raced.
    expect(stored.attempt).toBe(2);
  });
});
