import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fc from 'fast-check';
import sift, { type Query } from 'sift';

// ---------------------------------------------------------------------------
// In-memory fakes for the two ledger collections. Matching uses sift (the
// MongoDB-semantics matcher Mongoose depends on); updates apply $set/$inc/
// $setOnInsert; upsert enforces the unique compound key by throwing 11000 on a
// collision, exactly as MongoDB does. This was validated against a real mongod:
// a fresh claim upserts, while `sent`/`unknown`/at-limit rows collide with 11000.
// ---------------------------------------------------------------------------

type Doc = Record<string, any>;

function applyUpdate(doc: Doc, update: Doc): void {
  if (update.$set) Object.assign(doc, update.$set);
  if (update.$inc) for (const [k, v] of Object.entries(update.$inc)) doc[k] = (doc[k] ?? 0) + (v as number);
}

function buildInsert(query: Doc, update: Doc): Doc {
  const doc: Doc = {};
  for (const [k, v] of Object.entries(query)) {
    if (k.startsWith('$')) continue;
    const isOperator =
      v !== null && typeof v === 'object' && !(v instanceof Date) &&
      Object.keys(v).some((kk) => kk.startsWith('$'));
    if (!isOperator) doc[k] = v;
  }
  if (update.$setOnInsert) Object.assign(doc, update.$setOnInsert);
  if (update.$set) Object.assign(doc, update.$set);
  if (update.$inc) for (const [k, v] of Object.entries(update.$inc)) doc[k] = (doc[k] ?? 0) + (v as number);
  return doc;
}

const dupKeyError = () => Object.assign(new Error('E11000 duplicate key'), { code: 11000 });

function storeApi(arr: Doc[], uniqueKeys: string[], prefix: string, seq: { n: number }) {
  const keyOf = (d: Doc) => uniqueKeys.map((k) => String(d[k])).join('|');
  return {
    create: async (doc: Doc) => {
      if (arr.some((d) => keyOf(d) === keyOf(doc))) throw dupKeyError();
      const rec = { _id: `${prefix}-${++seq.n}`, ...doc };
      arr.push(rec);
      return { ...rec };
    },
    findOne: async (q: Query<Doc>) => {
      const m = arr.find(sift(q));
      return m ? { ...m } : null;
    },
    findOneAndUpdate: async (q: Query<Doc>, upd: Doc, opts: Doc = {}) => {
      const m = arr.find(sift(q));
      if (m) {
        applyUpdate(m, upd);
        return opts.new ? { ...m } : { ...m };
      }
      if (opts.upsert) {
        const ins = buildInsert(q as Doc, upd);
        if (arr.some((d) => keyOf(d) === keyOf(ins))) throw dupKeyError();
        ins._id = `${prefix}-${++seq.n}`;
        arr.push(ins);
        return opts.new ? { ...ins } : null;
      }
      return null;
    },
    updateOne: async (q: Query<Doc>, upd: Doc) => {
      const m = arr.find(sift(q));
      if (m) applyUpdate(m, upd);
      return { matchedCount: m ? 1 : 0 };
    },
    countDocuments: async (q: Query<Doc> = {}) => arr.filter(sift(q)).length,
    exists: async (q: Query<Doc>) => {
      const m = arr.find(sift(q));
      return m ? { _id: m._id } : null;
    },
  };
}

// Backing arrays + delegators. The delegators are declared before vi.mock so the
// (lazily invoked) mock factories can close over them.
let jobRunDocs: Doc[] = [];
let rlDocs: Doc[] = [];
const jobRunSeq = { n: 0 };
const rlSeq = { n: 0 };

const jobRunCreate = vi.fn();
const jobRunFindOne = vi.fn();
const jobRunFindOneAndUpdate = vi.fn();
const jobRunUpdateOne = vi.fn();
const jobRunCountDocuments = vi.fn();
const jobRunExists = vi.fn();

const rlFindOne = vi.fn();
const rlFindOneAndUpdate = vi.fn();
const rlUpdateOne = vi.fn();
const rlCountDocuments = vi.fn();
const rlExists = vi.fn();

const appUserFind = vi.fn();
const appUserUpdateOne = vi.fn();
const sendReminderEmail = vi.fn();

function wireStores(): void {
  const jr = storeApi(jobRunDocs, ['job', 'monthKey'], 'run', jobRunSeq);
  const rl = storeApi(rlDocs, ['job', 'monthKey', 'userId'], 'rl', rlSeq);
  jobRunCreate.mockImplementation(jr.create);
  jobRunFindOne.mockImplementation(jr.findOne);
  jobRunFindOneAndUpdate.mockImplementation(jr.findOneAndUpdate);
  jobRunUpdateOne.mockImplementation(jr.updateOne);
  jobRunCountDocuments.mockImplementation(jr.countDocuments);
  jobRunExists.mockImplementation(jr.exists);
  rlFindOne.mockImplementation(rl.findOne);
  rlFindOneAndUpdate.mockImplementation(rl.findOneAndUpdate);
  rlUpdateOne.mockImplementation(rl.updateOne);
  rlCountDocuments.mockImplementation(rl.countDocuments);
  rlExists.mockImplementation(rl.exists);
}

/** Reset both in-memory stores and re-wire the delegators (used in beforeEach and inside property runs). */
function resetStores(seedJobRuns: Doc[] = [], seedRecipients: Doc[] = []): void {
  jobRunDocs.length = 0;
  rlDocs.length = 0;
  jobRunSeq.n = 0;
  rlSeq.n = 0;
  for (const d of seedJobRuns) jobRunDocs.push({ _id: d._id ?? `run-seed-${++jobRunSeq.n}`, ...d });
  for (const d of seedRecipients) rlDocs.push({ _id: d._id ?? `rl-seed-${++rlSeq.n}`, ...d });
  wireStores();
}

vi.mock('../../src/models/JobRun', () => ({
  default: {
    create: (...a: unknown[]) => jobRunCreate(...a),
    findOne: (...a: unknown[]) => jobRunFindOne(...a),
    findOneAndUpdate: (...a: unknown[]) => jobRunFindOneAndUpdate(...a),
    updateOne: (...a: unknown[]) => jobRunUpdateOne(...a),
    countDocuments: (...a: unknown[]) => jobRunCountDocuments(...a),
    exists: (...a: unknown[]) => jobRunExists(...a),
  },
}));

vi.mock('../../src/models/ReminderRecipientLog', () => ({
  default: {
    findOne: (...a: unknown[]) => rlFindOne(...a),
    findOneAndUpdate: (...a: unknown[]) => rlFindOneAndUpdate(...a),
    updateOne: (...a: unknown[]) => rlUpdateOne(...a),
    countDocuments: (...a: unknown[]) => rlCountDocuments(...a),
    exists: (...a: unknown[]) => rlExists(...a),
  },
}));

vi.mock('../../src/models/AppUser', () => ({
  default: {
    find: (...args: unknown[]) => appUserFind(...args),
    updateOne: (...args: unknown[]) => appUserUpdateOne(...args),
  },
}));

vi.mock('../../src/utils/EmailService/emailutils', () => ({
  EmailUtils: { sendReminderEmail: (...args: unknown[]) => sendReminderEmail(...args) },
}));

// The schedule module is left REAL (pure cron math, no DB) so the catch-up gate
// is exercised against genuine schedule arithmetic.

import {
  runMonthlyReminder,
  runMonthlyReminderCatchUp,
  monthKeyOf,
} from '../../src/jobs/monthlyReminder.job';

const JOB = 'monthlyReminder';
const MONTH = '2026-08';
const NOW = new Date('2026-08-14T09:00:00Z'); // the default schedule's instant, so the catch-up gate is open
const DAY_MS = 24 * 60 * 60 * 1000;
const INACTIVE_DAYS = 30;
const cutoffFor = (now: Date) => new Date(now.getTime() - INACTIVE_DAYS * DAY_MS);
/** A lastSeenAt well before NOW's cutoff: dormant by activity. */
const STALE = new Date(cutoffFor(NOW).getTime() - 90 * DAY_MS);

const inactiveUser = (email: string, username: string, id = email) => ({ _id: id, email, username });

/** The single JobRun the store holds after a run. */
const theRun = () => {
  expect(jobRunDocs).toHaveLength(1);
  return jobRunDocs[0];
};

beforeEach(() => {
  vi.clearAllMocks();
  resetStores();
  // Default no-op so the reminderEmailCount $inc after each send never throws in
  // tests that stub appUserFind directly; useUserStore replaces it with a store
  // writer when per-user state matters.
  appUserUpdateOne.mockResolvedValue({ matchedCount: 1 });
});

describe('monthKeyOf', () => {
  it('derives a UTC-based YYYY-MM key', () => {
    expect(monthKeyOf(new Date('2026-08-14T09:00:00Z'))).toBe('2026-08');
    expect(monthKeyOf(new Date('2026-12-31T23:59:59Z'))).toBe('2026-12');
    expect(monthKeyOf(new Date('2026-01-01T00:00:00Z'))).toBe('2026-01');
  });
});

describe('runMonthlyReminder — fresh month', () => {
  it('emails every inactive user, tracks each send, and finalizes completed', async () => {
    appUserFind.mockResolvedValue([inactiveUser('a@x.com', 'alice'), inactiveUser('b@x.com', 'bob')]);
    sendReminderEmail.mockResolvedValue({});

    const result = await runMonthlyReminder(NOW);

    expect(result).toEqual({ outcome: 'ran', totalFound: 2, sent: 2, failed: 0 });
    // Fresh claim creates the month record with per-recipient tracking on.
    expect(jobRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({ job: JOB, monthKey: MONTH, status: 'running', recipientTracking: true })
    );
    // Recipient query excludes soft-deleted accounts (PR #154) and honours the
    // consent clauses (EMAIL-03): notifications toggle and email opt-out.
    expect(appUserFind).toHaveBeenCalledWith(
      expect.objectContaining({
        email: { $exists: true, $ne: null },
        deleted: { $ne: true },
        allowPushNotifications: { $ne: false },
        allowReminderEmails: { $ne: false },
        // EMAIL-02: inactivity by activity (lastSeenAt), not last password entry.
        lastSeenAt: { $lt: expect.any(Date) },
      })
    );
    // The legacy `lastLoginDateTime` / `$exists: false` arms are gone.
    expect(appUserFind.mock.calls[0][0]).not.toHaveProperty('$or');
    expect(appUserFind.mock.calls[0][0]).not.toHaveProperty('lastLoginDateTime');
    expect(sendReminderEmail).toHaveBeenCalledTimes(2);
    expect(sendReminderEmail.mock.calls.map((c) => [c[0], c[1]])).toEqual(
      expect.arrayContaining([
        ['a@x.com', 'alice'],
        ['b@x.com', 'bob'],
      ])
    );
    // Every send recorded per recipient as `sent`.
    expect(rlDocs.map((d) => d.status).sort()).toEqual(['sent', 'sent']);
    // Finalize scoped to this attempt; totals from the ledger.
    expect(theRun()).toMatchObject({ status: 'completed', totalFound: 2, sent: 2, failed: 0, attempt: 1 });
    expect(jobRunUpdateOne).toHaveBeenCalledWith(
      { _id: 'run-1', attempt: 1 },
      expect.objectContaining({ $set: expect.objectContaining({ status: 'completed' }) })
    );
  });

  it('skips the month when another instance already holds a fresh running record', async () => {
    resetStores([
      { job: JOB, monthKey: MONTH, status: 'running', startedAt: NOW, heartbeatAt: NOW, recipientTracking: true, attempt: 1 },
    ]);
    appUserFind.mockResolvedValue([inactiveUser('a@x.com', 'alice')]);

    const result = await runMonthlyReminder(NOW);

    expect(result).toEqual({ outcome: 'skipped', totalFound: 0, sent: 0, failed: 0 });
    expect(appUserFind).not.toHaveBeenCalled();
    expect(sendReminderEmail).not.toHaveBeenCalled();
  });

  it('counts a failed send, records it, and does not abort the batch', async () => {
    appUserFind.mockResolvedValue([inactiveUser('a@x.com', 'alice'), inactiveUser('b@x.com', 'bob')]);
    sendReminderEmail.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('ACS throttled'));

    const result = await runMonthlyReminder(NOW);

    expect(result).toEqual({ outcome: 'ran', totalFound: 2, sent: 1, failed: 1 });
    expect(sendReminderEmail).toHaveBeenCalledTimes(2);
    const byUser = Object.fromEntries(rlDocs.map((d) => [d.userId, d.status]));
    expect(byUser).toEqual({ 'a@x.com': 'sent', 'b@x.com': 'failed' });
    expect(rlDocs.find((d) => d.userId === 'b@x.com')?.lastError).toBe('ACS throttled');
    expect(theRun()).toMatchObject({ status: 'completed', sent: 1, failed: 1 });
  });

  it('marks the run failed (scoped to its attempt) and rethrows when the user query throws', async () => {
    appUserFind.mockRejectedValue(new Error('db down'));

    await expect(runMonthlyReminder(NOW)).rejects.toThrow('db down');

    expect(sendReminderEmail).not.toHaveBeenCalled();
    expect(theRun()).toMatchObject({ status: 'failed', errorSummary: 'db down', attempt: 1 });
    expect(jobRunUpdateOne).toHaveBeenCalledWith(
      { _id: 'run-1', attempt: 1 },
      expect.objectContaining({ $set: expect.objectContaining({ status: 'failed' }) })
    );
  });
});

describe('soft-deleted accounts (PR #154 contract)', () => {
  // **Validates: deleted-users Requirements 2.1, 2.2**
  it('never emails a soft-deleted, long-inactive user and records an all-zero completed run', async () => {
    useUserStore([
      {
        email: 'gone@x.com',
        username: 'gone',
        lastLoginDateTime: new Date(cutoffFor(NOW).getTime() - 180 * DAY_MS),
        lastSeenAt: new Date(cutoffFor(NOW).getTime() - 180 * DAY_MS),
        deleted: true,
      },
    ]);
    sendReminderEmail.mockResolvedValue({});

    const result = await runMonthlyReminder(NOW);

    expect(result).toEqual({ outcome: 'ran', totalFound: 0, sent: 0, failed: 0 });
    expect(sendReminderEmail).not.toHaveBeenCalled();
    expect(theRun()).toMatchObject({ status: 'completed', totalFound: 0, sent: 0, failed: 0 });
  });
});

describe('recipient selection preservation (PR #154 contract)', () => {
  const expectCompletedTotals = (totalFound: number, sent: number, failed: number) =>
    expect(theRun()).toMatchObject({ status: 'completed', totalFound, sent, failed });

  beforeEach(() => {
    sendReminderEmail.mockResolvedValue({});
  });

  // **Validates: deleted-users Requirement 3.1**
  it('sends exactly one reminder to each non-deleted inactive user with an email', async () => {
    useUserStore([
      { _id: 'u-old', email: 'old@x.com', username: 'old', lastSeenAt: STALE, deleted: false },
      // No deleted field (legacy doc), dormant by activity -> still mailed.
      { _id: 'u-never', email: 'never@x.com', username: 'never', lastSeenAt: STALE },
    ]);

    const result = await runMonthlyReminder(NOW);

    expect(result).toEqual({ outcome: 'ran', totalFound: 2, sent: 2, failed: 0 });
    expect(sendReminderEmail.mock.calls.map((c) => [c[0], c[1]])).toEqual(
      expect.arrayContaining([
        ['old@x.com', 'old'],
        ['never@x.com', 'never'],
      ])
    );
    expectCompletedTotals(2, 2, 0);
  });

  // **Validates: deleted-users Requirement 3.2**
  it('skips users last seen at or after the cutoff', async () => {
    const cutoff = cutoffFor(NOW).getTime();
    useUserStore([
      { _id: 'u-at', email: 'at@x.com', username: 'at', lastSeenAt: new Date(cutoff), deleted: false },
      { _id: 'u-after', email: 'after@x.com', username: 'after', lastSeenAt: new Date(cutoff + 1) },
      { _id: 'u-recent', email: 'recent@x.com', username: 'recent', lastSeenAt: new Date(NOW.getTime() - DAY_MS), deleted: false },
    ]);

    const result = await runMonthlyReminder(NOW);

    expect(result).toEqual({ outcome: 'ran', totalFound: 0, sent: 0, failed: 0 });
    expect(sendReminderEmail).not.toHaveBeenCalled();
    expectCompletedTotals(0, 0, 0);
  });

  // **Validates: deleted-users Requirement 3.3**
  it('skips inactive users with no email field or a null email', async () => {
    useUserStore([
      { _id: 'u-noemail', username: 'noEmail', deleted: false, lastSeenAt: STALE },
      { _id: 'u-null', email: null, username: 'nullEmail', lastSeenAt: STALE },
    ]);

    const result = await runMonthlyReminder(NOW);

    expect(result).toEqual({ outcome: 'ran', totalFound: 0, sent: 0, failed: 0 });
    expect(sendReminderEmail).not.toHaveBeenCalled();
    expectCompletedTotals(0, 0, 0);
  });
});

describe('consent and repeat cap (EMAIL-03)', () => {
  beforeEach(() => {
    sendReminderEmail.mockResolvedValue({});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // Governing preference: honour the in-app notifications toggle (policy §7).
  it('skips a user who turned notifications off (allowPushNotifications=false)', async () => {
    useUserStore([
      { _id: 'u-push', email: 'push@x.com', username: 'push', deleted: false, allowPushNotifications: false, lastSeenAt: STALE },
      { _id: 'u-ok', email: 'ok@x.com', username: 'ok', lastSeenAt: STALE },
    ]);

    const result = await runMonthlyReminder(NOW);

    expect(sendReminderEmail.mock.calls.map(([e]) => e)).toEqual(['ok@x.com']);
    expect(result).toMatchObject({ outcome: 'ran', sent: 1 });
  });

  // Governing preference: honour the dedicated email unsubscribe opt-out.
  it('skips a user who unsubscribed from reminder emails (allowReminderEmails=false)', async () => {
    useUserStore([
      { _id: 'u-unsub', email: 'unsub@x.com', username: 'unsub', allowReminderEmails: false, lastSeenAt: STALE },
      { _id: 'u-ok', email: 'ok@x.com', username: 'ok', lastSeenAt: STALE },
    ]);

    await runMonthlyReminder(NOW);

    expect(sendReminderEmail.mock.calls.map(([e]) => e)).toEqual(['ok@x.com']);
  });

  it('skips an address at the repeat cap and still mails those below it (and legacy docs)', async () => {
    useUserStore([
      { _id: 'u-capped', email: 'capped@x.com', username: 'capped', reminderEmailCount: 6, lastSeenAt: STALE },
      { _id: 'u-under', email: 'under@x.com', username: 'under', reminderEmailCount: 5, lastSeenAt: STALE },
      { _id: 'u-legacy', email: 'legacy@x.com', username: 'legacy', lastSeenAt: STALE }, // no counter field → mailed
    ]);

    await runMonthlyReminder(NOW);

    expect(sendReminderEmail.mock.calls.map(([e]) => e).sort()).toEqual(['legacy@x.com', 'under@x.com']);
  });

  it('increments reminderEmailCount on a successful send', async () => {
    const docs: UserDoc[] = [{ _id: 'u-under', email: 'under@x.com', username: 'under', reminderEmailCount: 5, lastSeenAt: STALE }];
    useUserStore(docs);

    await runMonthlyReminder(NOW);

    expect(appUserUpdateOne).toHaveBeenCalledWith({ _id: 'u-under' }, { $inc: { reminderEmailCount: 1 } });
    expect(docs[0].reminderEmailCount).toBe(6);
  });

  it('passes a per-user unsubscribe URL to the reminder email when BACKEND_URL is set', async () => {
    vi.stubEnv('BACKEND_URL', 'https://api.cervitech.test');
    useUserStore([{ _id: 'u-under', email: 'under@x.com', username: 'under', lastSeenAt: STALE }]);

    await runMonthlyReminder(NOW);

    const [to, username, url] = sendReminderEmail.mock.calls[0] as [string, string, string];
    expect(to).toBe('under@x.com');
    expect(username).toBe('under');
    expect(url).toMatch(/^https:\/\/api\.cervitech\.test\/api\/v1\/users\/unsubscribe\/[\w.-]+$/);
  });

  it('sends without an unsubscribe URL when BACKEND_URL is not configured', async () => {
    vi.stubEnv('BACKEND_URL', undefined);
    useUserStore([{ _id: 'u-under', email: 'under@x.com', username: 'under', lastSeenAt: STALE }]);

    await runMonthlyReminder(NOW);

    const url = (sendReminderEmail.mock.calls[0] as unknown[])[2];
    expect(url).toBeUndefined();
  });
});

describe('activity signal: lastSeenAt, not last login (EMAIL-02)', () => {
  beforeEach(() => {
    sendReminderEmail.mockResolvedValue({});
  });

  // The ticket's required case: the app restores sessions from a stored token
  // and never re-logs in, so a daily user's login goes stale while they are active.
  it('does not email a user with recent activity but a stale login', async () => {
    useUserStore([
      {
        _id: 'u-daily',
        email: 'daily@x.com',
        username: 'daily',
        lastLoginDateTime: new Date(cutoffFor(NOW).getTime() - 200 * DAY_MS),
        lastSeenAt: new Date(NOW.getTime() - DAY_MS),
      },
    ]);

    const result = await runMonthlyReminder(NOW);

    expect(sendReminderEmail).not.toHaveBeenCalled();
    expect(result).toEqual({ outcome: 'ran', totalFound: 0, sent: 0, failed: 0 });
  });

  it('emails a user whose activity is stale, whatever their login says', async () => {
    useUserStore([
      {
        _id: 'u-gone',
        email: 'gone@x.com',
        username: 'gone',
        lastLoginDateTime: new Date(cutoffFor(NOW).getTime() - 200 * DAY_MS),
        lastSeenAt: STALE,
      },
    ]);

    await runMonthlyReminder(NOW);

    expect(sendReminderEmail.mock.calls.map(([e]) => e)).toEqual(['gone@x.com']);
  });

  // Decision on the old `{ lastLoginDateTime: { $exists: false } }` arm: dropped.
  // A legacy account with no activity evidence at all is not emailed blind;
  // the backfill gives every account with any evidence a lastSeenAt.
  it('does not email a legacy account with no lastSeenAt and no lastLoginDateTime', async () => {
    useUserStore([{ _id: 'u-legacy', email: 'legacy@x.com', username: 'legacy' }]);

    const result = await runMonthlyReminder(NOW);

    expect(sendReminderEmail).not.toHaveBeenCalled();
    expect(result.totalFound).toBe(0);
  });

  it('does not email an account that has a stale login but no lastSeenAt (not yet backfilled)', async () => {
    useUserStore([
      {
        _id: 'u-unfilled',
        email: 'unfilled@x.com',
        username: 'unfilled',
        lastLoginDateTime: new Date(cutoffFor(NOW).getTime() - 200 * DAY_MS),
      },
    ]);

    await runMonthlyReminder(NOW);

    expect(sendReminderEmail).not.toHaveBeenCalled();
  });
});

describe('runMonthlyReminderCatchUp — schedule gate', () => {
  // **Validates: run-mechanics Requirement 2.1** (the ticket's exploration case)
  it('sends nothing and writes no record when booted before the scheduled day', async () => {
    const beforeScheduledDay = new Date('2026-08-02T09:00:00Z');
    appUserFind.mockResolvedValue([inactiveUser('a@x.com', 'alice')]);

    const result = await runMonthlyReminderCatchUp(beforeScheduledDay);

    expect(result.outcome).toBe('skipped');
    expect(sendReminderEmail).not.toHaveBeenCalled();
    expect(jobRunCreate).not.toHaveBeenCalled();
    expect(jobRunDocs).toHaveLength(0);
  });

  // **Validates: run-mechanics Requirement 2.2**
  it('runs the month when booted at/after the scheduled day with no record yet', async () => {
    appUserFind.mockResolvedValue([inactiveUser('a@x.com', 'alice')]);
    sendReminderEmail.mockResolvedValue({});

    const result = await runMonthlyReminderCatchUp(NOW);

    expect(result).toEqual({ outcome: 'ran', totalFound: 1, sent: 1, failed: 0 });
    expect(jobRunCreate).toHaveBeenCalled();
    expect(sendReminderEmail).toHaveBeenCalledWith('a@x.com', 'alice', undefined);
  });

  // **Validates: run-mechanics Requirement 3.1**
  it('skips a completed month with no retryable failures', async () => {
    resetStores(
      [{ job: JOB, monthKey: MONTH, status: 'completed', startedAt: NOW, recipientTracking: true, attempt: 1, sent: 5, failed: 0 }],
      [{ job: JOB, monthKey: MONTH, userId: 'a@x.com', status: 'sent', attempts: 1 }]
    );

    const result = await runMonthlyReminderCatchUp(NOW);

    expect(result).toEqual({ outcome: 'skipped', totalFound: 0, sent: 0, failed: 0 });
    expect(appUserFind).not.toHaveBeenCalled();
    expect(sendReminderEmail).not.toHaveBeenCalled();
  });

  // **Validates: run-mechanics Requirement 3.2**
  it('skips when another instance is actively running (fresh heartbeat)', async () => {
    resetStores([
      { job: JOB, monthKey: MONTH, status: 'running', startedAt: NOW, heartbeatAt: NOW, recipientTracking: true, attempt: 1 },
    ]);

    const result = await runMonthlyReminderCatchUp(NOW);

    expect(result).toEqual({ outcome: 'skipped', totalFound: 0, sent: 0, failed: 0 });
    expect(appUserFind).not.toHaveBeenCalled();
  });
});

describe('runMonthlyReminderCatchUp — in-place reclaim (no second (job, monthKey) record)', () => {
  // **Validates: run-mechanics Requirements 2.6, 1.3** (reclaim a stale running record, not a second insert)
  it('reclaims a running record whose heartbeat went stale and resumes it', async () => {
    const staleHeartbeat = new Date(NOW.getTime() - 3 * 60 * 60 * 1000);
    resetStores([
      { job: JOB, monthKey: MONTH, status: 'running', startedAt: new Date(NOW.getTime() - 4 * 60 * 60 * 1000), heartbeatAt: staleHeartbeat, recipientTracking: true, attempt: 1 },
    ]);
    appUserFind.mockResolvedValue([inactiveUser('a@x.com', 'alice')]);
    sendReminderEmail.mockResolvedValue({});

    const result = await runMonthlyReminderCatchUp(NOW);

    expect(result).toEqual({ outcome: 'ran', totalFound: 1, sent: 1, failed: 0 });
    expect(jobRunDocs).toHaveLength(1); // reclaimed in place — no duplicate insert
    expect(theRun()).toMatchObject({ status: 'completed', attempt: 2 });
    expect(sendReminderEmail).toHaveBeenCalledWith('a@x.com', 'alice', undefined);
  });

  // **Validates: run-mechanics Requirements 1.3, 1.4, 2.6** (a failed month can be retried)
  it('reclaims a failed month and retries the recipient whose send failed', async () => {
    resetStores(
      [{ job: JOB, monthKey: MONTH, status: 'failed', startedAt: NOW, heartbeatAt: NOW, recipientTracking: true, attempt: 1, errorSummary: 'crash' }],
      [{ job: JOB, monthKey: MONTH, userId: 'a@x.com', status: 'failed', attempts: 1, lastError: 'ACS throttled' }]
    );
    appUserFind.mockResolvedValue([inactiveUser('a@x.com', 'alice')]);
    sendReminderEmail.mockResolvedValue({});

    const result = await runMonthlyReminderCatchUp(NOW);

    expect(result).toEqual({ outcome: 'ran', totalFound: 1, sent: 1, failed: 0 });
    expect(jobRunDocs).toHaveLength(1);
    expect(theRun()).toMatchObject({ status: 'completed', attempt: 2 });
    expect(rlDocs.find((d) => d.userId === 'a@x.com')).toMatchObject({ status: 'sent', attempts: 2 });
  });

  // **Validates: run-mechanics Requirement 2.9** (legacy record never auto-resumed)
  it('does not auto-resume a pre-tracking failed record', async () => {
    resetStores([
      { job: JOB, monthKey: MONTH, status: 'failed', startedAt: NOW, attempt: 1 /* no recipientTracking */ },
    ]);
    appUserFind.mockResolvedValue([inactiveUser('a@x.com', 'alice')]);

    const result = await runMonthlyReminderCatchUp(NOW);

    expect(result).toEqual({ outcome: 'skipped', totalFound: 0, sent: 0, failed: 0 });
    expect(appUserFind).not.toHaveBeenCalled();
    expect(sendReminderEmail).not.toHaveBeenCalled();
    expect(jobRunFindOneAndUpdate).not.toHaveBeenCalled(); // never reclaimed
  });
});

describe('resume recipient policy (no duplicate sends)', () => {
  const seedFailedMonth = (recipients: Doc[]) =>
    resetStores(
      [{ job: JOB, monthKey: MONTH, status: 'failed', startedAt: NOW, heartbeatAt: NOW, recipientTracking: true, attempt: 1 }],
      recipients.map((r) => ({ job: JOB, monthKey: MONTH, ...r }))
    );

  // **Validates: run-mechanics Requirement 2.5**
  it('on resume, emails only never-attempted and under-limit failed recipients', async () => {
    const limit = 3;
    seedFailedMonth([
      { userId: 'sent@x.com', status: 'sent', attempts: 1 },
      { userId: 'unknown@x.com', status: 'unknown', attempts: 1 },
      { userId: 'fresh@x.com', status: 'claimed', claimedAt: NOW, attempts: 1 },
      { userId: 'atlimit@x.com', status: 'failed', attempts: limit },
      { userId: 'retry@x.com', status: 'failed', attempts: 1 },
    ]);
    appUserFind.mockResolvedValue([
      inactiveUser('sent@x.com', 'u1', 'sent@x.com'),
      inactiveUser('unknown@x.com', 'u2', 'unknown@x.com'),
      inactiveUser('fresh@x.com', 'u3', 'fresh@x.com'),
      inactiveUser('atlimit@x.com', 'u4', 'atlimit@x.com'),
      inactiveUser('retry@x.com', 'u5', 'retry@x.com'),
      inactiveUser('new@x.com', 'u6', 'new@x.com'),
    ]);
    sendReminderEmail.mockResolvedValue({});

    const result = await runMonthlyReminderCatchUp(NOW);

    expect(result.outcome).toBe('ran');
    expect(sendReminderEmail.mock.calls.map(([e]) => e).sort()).toEqual(['new@x.com', 'retry@x.com']);
  });

  // **Validates: run-mechanics Requirement 2.7** (stale claim resolved unknown, never re-emailed)
  it('marks a stale, unresolved claim unknown and never emails that recipient', async () => {
    const staleClaim = new Date(NOW.getTime() - 3 * 60 * 60 * 1000);
    seedFailedMonth([{ userId: 'inflight@x.com', status: 'claimed', claimedAt: staleClaim, attempts: 1 }]);
    appUserFind.mockResolvedValue([inactiveUser('inflight@x.com', 'u1', 'inflight@x.com')]);
    sendReminderEmail.mockResolvedValue({});

    await runMonthlyReminderCatchUp(NOW);

    expect(sendReminderEmail).not.toHaveBeenCalled();
    expect(rlDocs.find((d) => d.userId === 'inflight@x.com')).toMatchObject({ status: 'unknown' });
  });

  // **Validates: run-mechanics Requirement 2.4** (claim recorded before the email call)
  it('claims a recipient before calling the email service', async () => {
    appUserFind.mockResolvedValue([inactiveUser('a@x.com', 'alice')]);
    let statusAtSend: string | undefined;
    sendReminderEmail.mockImplementation(async () => {
      statusAtSend = rlDocs.find((d) => d.userId === 'a@x.com')?.status;
      return {};
    });

    await runMonthlyReminder(NOW);

    expect(statusAtSend).toBe('claimed'); // claimed before the send resolved
    expect(rlDocs.find((d) => d.userId === 'a@x.com')).toMatchObject({ status: 'sent' });
  });

  // **Validates: run-mechanics Requirement 3.5 (finalize totals) + resume correctness**
  it('finalizes cumulative totals from the recipient ledger, not just this attempt', async () => {
    resetStores(
      [{ job: JOB, monthKey: MONTH, status: 'completed', startedAt: NOW, heartbeatAt: NOW, recipientTracking: true, attempt: 1, sent: 1, failed: 1 }],
      [
        { job: JOB, monthKey: MONTH, userId: 'done@x.com', status: 'sent', attempts: 1 },
        { job: JOB, monthKey: MONTH, userId: 'retry@x.com', status: 'failed', attempts: 1 },
      ]
    );
    appUserFind.mockResolvedValue([
      inactiveUser('done@x.com', 'u1', 'done@x.com'),
      inactiveUser('retry@x.com', 'u2', 'retry@x.com'),
    ]);
    sendReminderEmail.mockResolvedValue({});

    const result = await runMonthlyReminderCatchUp(NOW);

    // Only retry@x.com is emailed this attempt, but totals reflect both: done (prior) + retry (now).
    expect(sendReminderEmail.mock.calls.map(([e]) => e)).toEqual(['retry@x.com']);
    expect(result).toEqual({ outcome: 'ran', totalFound: 2, sent: 2, failed: 0 });
    expect(theRun()).toMatchObject({ status: 'completed', totalFound: 2, sent: 2, failed: 0, attempt: 2 });
  });
});

// ---------------------------------------------------------------------------
// PR #154 property harness: an AppUser store queried through sift, document
// generators, and the reference recipient-selection model. Preserved verbatim
// so the deleted-users correctness properties keep guarding this file.
// ---------------------------------------------------------------------------

type UserDoc = {
  _id?: string;
  email?: string | null;
  username: string;
  lastLoginDateTime?: Date;
  lastSeenAt?: Date;
  deleted?: boolean;
  allowPushNotifications?: boolean;
  allowReminderEmails?: boolean;
  reminderEmailCount?: number;
};

const useUserStore = (docs: readonly UserDoc[]) => {
  const store = docs as UserDoc[];
  appUserFind.mockImplementation(async (filter: Query<UserDoc>) => {
    const matches = sift(filter);
    return store.filter((doc) => matches(doc));
  });
  // Mirror AppUser.updateOne against the same in-memory docs so a reminderEmailCount
  // $inc is observable (and the query's cap clause sees the updated value).
  appUserUpdateOne.mockImplementation(async (filter: Query<UserDoc>, update: Doc) => {
    const m = store.find(sift(filter));
    if (m) applyUpdate(m as Doc, update);
    return { matchedCount: m ? 1 : 0 };
  });
};

/** A timestamp around `now`'s cutoff, or `undefined` for an absent field. */
const timestampArb = (now: Date): fc.Arbitrary<Date | undefined> => {
  const cutoff = cutoffFor(now).getTime();
  return fc.oneof(
    fc.constant(undefined),
    fc.integer({ min: 2, max: 3 * 365 }).map((days) => new Date(cutoff - days * DAY_MS)),
    fc.constant(new Date(cutoff)),
    fc.constant(new Date(cutoff - 1)),
    fc.constant(new Date(cutoff + 1)),
    fc.integer({ min: 0, max: 29 * DAY_MS }).map((ms) => new Date(now.getTime() - ms))
  );
};

const userDocsArb = (now: Date): fc.Arbitrary<UserDoc[]> =>
  fc
    .array(
      fc.record({
        email: fc.constantFrom('present', 'null', 'absent'),
        // Independent of each other: the app restores sessions without logging
        // in, so a stale login with recent activity is the common real case.
        lastLoginDateTime: timestampArb(now),
        lastSeenAt: timestampArb(now),
        deleted: fc.constantFrom(true, false, undefined),
      }),
      { maxLength: 20 }
    )
    .map((shapes) =>
      shapes.map((shape, i) => {
        const doc: UserDoc = { _id: `u${i}`, username: `user${i}` };
        if (shape.email === 'present') doc.email = `user${i}@example.com`;
        if (shape.email === 'null') doc.email = null;
        if (shape.lastLoginDateTime !== undefined) doc.lastLoginDateTime = shape.lastLoginDateTime;
        if (shape.lastSeenAt !== undefined) doc.lastSeenAt = shape.lastSeenAt;
        if (shape.deleted !== undefined) doc.deleted = shape.deleted;
        return doc;
      })
    );

const reminderScenarioArb: fc.Arbitrary<{ now: Date; docs: UserDoc[] }> = fc
  .date({ min: new Date('2020-01-01T00:00:00Z'), max: new Date('2035-12-31T23:59:59Z'), noInvalidDate: true })
  .chain((now) => userDocsArb(now).map((docs) => ({ now, docs })));

/**
 * Reference selection: email present and non-null, AND last seen before the
 * cutoff (a missing lastSeenAt is no activity evidence -> never emailed),
 * AND not soft-deleted. lastLoginDateTime plays no part (EMAIL-02).
 */
const isReferenceRecipient = (doc: UserDoc, now: Date): boolean => {
  const hasEmail = doc.email !== undefined && doc.email !== null;
  const inactive =
    doc.lastSeenAt !== undefined && doc.lastSeenAt.getTime() < cutoffFor(now).getTime();
  return hasEmail && inactive && doc.deleted !== true;
};

const referenceRecipients = (docs: readonly UserDoc[], now: Date): UserDoc[] =>
  docs.filter((doc) => isReferenceRecipient(doc, now));

describe('Property 1: recipient selection equals the reference model', () => {
  // Feature: monthly-reminder-deleted-users, Property 1
  // **Validates: deleted-users Requirements 2.1, 3.1, 3.2, 3.3**
  it(
    'emails exactly the reference selection and never a soft-deleted account',
    async () => {
      let bugConditionRuns = 0;
      await fc.assert(
        fc.asyncProperty(reminderScenarioArb, async ({ now, docs }) => {
          resetStores();
          sendReminderEmail.mockReset();
          sendReminderEmail.mockResolvedValue({});
          useUserStore(docs);

          if (docs.some((doc) => doc.deleted === true && isReferenceRecipient({ ...doc, deleted: false }, now))) {
            bugConditionRuns++;
          }

          await runMonthlyReminder(now);

          const calls = sendReminderEmail.mock.calls as [string, string][];
          const sentEmails = calls.map(([email]) => email).sort();
          const expectedEmails = referenceRecipients(docs, now).map((doc) => doc.email as string).sort();
          expect(sentEmails).toEqual(expectedEmails);

          const docsByEmail = new Map(
            docs.flatMap((doc) => (typeof doc.email === 'string' ? [[doc.email, doc] as const] : []))
          );
          for (const [email, username] of calls) {
            const doc = docsByEmail.get(email);
            expect(doc?.username).toBe(username);
            expect(doc?.deleted).not.toBe(true);
          }
        }),
        { numRuns: 1000 }
      );
      expect(bugConditionRuns).toBeGreaterThan(0);
    },
    30_000
  );
});

describe('Property 2: run totals count only reference-model recipients', () => {
  const totalsScenarioArb = reminderScenarioArb.chain(({ now, docs }) =>
    fc.array(fc.boolean(), { minLength: docs.length, maxLength: docs.length }).map((outcomes) => ({ now, docs, outcomes }))
  );

  // Feature: monthly-reminder-deleted-users, Property 2
  // **Validates: deleted-users Requirements 2.2, 2.3**
  it(
    'finalizes totalFound, sent, and failed over the reference selection only',
    async () => {
      let failedSendRuns = 0;
      let emptySelectionRuns = 0;
      let allInactiveDeletedRuns = 0;

      await fc.assert(
        fc.asyncProperty(totalsScenarioArb, async ({ now, docs, outcomes }) => {
          resetStores();
          useUserStore(docs);

          const succeedsByEmail = new Map<string, boolean>();
          docs.forEach((doc, i) => {
            if (typeof doc.email === 'string') succeedsByEmail.set(doc.email, outcomes[i]);
          });
          sendReminderEmail.mockReset();
          sendReminderEmail.mockImplementation(async (email: string) => {
            if (succeedsByEmail.get(email)) return {};
            throw new Error('send failed');
          });

          const refs = referenceRecipients(docs, now);
          const expectedSent = refs.filter((doc) => succeedsByEmail.get(doc.email as string)).length;
          const expectedFailed = refs.length - expectedSent;

          if (expectedFailed > 0) failedSendRuns++;
          if (refs.length === 0 && docs.length > 0) emptySelectionRuns++;
          if (refs.length === 0 && docs.some((doc) => doc.deleted === true && isReferenceRecipient({ ...doc, deleted: false }, now))) {
            allInactiveDeletedRuns++;
          }

          const result = await runMonthlyReminder(now);

          expect(result).toEqual({ outcome: 'ran', totalFound: refs.length, sent: expectedSent, failed: expectedFailed });
          expect(jobRunDocs).toHaveLength(1);
          expect(jobRunDocs[0]).toMatchObject({ status: 'completed', totalFound: refs.length, sent: expectedSent, failed: expectedFailed });
          expect(expectedSent + expectedFailed).toBe(refs.length);
        }),
        { numRuns: 1000 }
      );

      expect(failedSendRuns).toBeGreaterThan(0);
      expect(emptySelectionRuns).toBeGreaterThan(0);
      expect(allInactiveDeletedRuns).toBeGreaterThan(0);
    },
    30_000
  );
});
