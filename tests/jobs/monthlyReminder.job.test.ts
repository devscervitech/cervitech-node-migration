import { describe, it, expect, vi, beforeEach } from 'vitest';
import fc from 'fast-check';
import sift, { type Query } from 'sift';

const jobRunCreate = vi.fn();
const jobRunFindOne = vi.fn();
const jobRunUpdateOne = vi.fn();
const appUserFind = vi.fn();
const sendReminderEmail = vi.fn();

vi.mock('../../src/models/JobRun', () => ({
  default: {
    create: (...args: unknown[]) => jobRunCreate(...args),
    findOne: (...args: unknown[]) => jobRunFindOne(...args),
    updateOne: (...args: unknown[]) => jobRunUpdateOne(...args),
  },
}));

vi.mock('../../src/models/AppUser', () => ({
  default: { find: (...args: unknown[]) => appUserFind(...args) },
}));

vi.mock('../../src/utils/EmailService/emailutils', () => ({
  EmailUtils: { sendReminderEmail: (...args: unknown[]) => sendReminderEmail(...args) },
}));

import { runMonthlyReminder, runMonthlyReminderCatchUp, monthKeyOf } from '../../src/jobs/monthlyReminder.job';

const NOW = new Date('2026-08-14T09:00:00Z');

const inactiveUser = (email: string, username: string) => ({ email, username });

// ---------------------------------------------------------------------------
// Property-test harness: an in-memory AppUser store queried with sift (the
// MongoDB-semantics matcher Mongoose depends on), document generators, and the
// reference recipient-selection model.
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;
const INACTIVE_DAYS = 30; // mirrors INACTIVE_DAYS in src/jobs/monthlyReminder.job.ts

/** The inactivity cutoff the job derives from its run time. */
const cutoffFor = (now: Date) => new Date(now.getTime() - INACTIVE_DAYS * DAY_MS);

/** An AppUser document as stored; an omitted key means the field is absent. */
type UserDoc = {
  email?: string | null;
  username: string;
  lastLoginDateTime?: Date;
  deleted?: boolean;
};

/**
 * Backs the mocked `AppUser.find` with `docs`: the exact filter object the job
 * passes is evaluated against every document with sift.
 */
const useUserStore = (docs: readonly UserDoc[]) => {
  appUserFind.mockImplementation(async (filter: Query<UserDoc>) => {
    const matches = sift(filter);
    return docs.filter((doc) => matches(doc));
  });
};

/** `lastLoginDateTime` values around the cutoff; `undefined` means the field is absent. */
const lastLoginArb = (now: Date): fc.Arbitrary<Date | undefined> => {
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

/**
 * Arrays of AppUser documents for a run at `now`. Each document varies `email`
 * (present / null / absent), `lastLoginDateTime` (see `lastLoginArb`), and
 * `deleted` (true / false / absent). Present emails are unique per array, so
 * recipients can be compared by email.
 */
const userDocsArb = (now: Date): fc.Arbitrary<UserDoc[]> =>
  fc
    .array(
      fc.record({
        email: fc.constantFrom('present', 'null', 'absent'),
        lastLoginDateTime: lastLoginArb(now),
        deleted: fc.constantFrom(true, false, undefined),
      }),
      { maxLength: 20 }
    )
    .map((shapes) =>
      shapes.map((shape, i) => {
        const doc: UserDoc = { username: `user${i}` };
        if (shape.email === 'present') doc.email = `user${i}@example.com`;
        if (shape.email === 'null') doc.email = null;
        if (shape.lastLoginDateTime !== undefined) doc.lastLoginDateTime = shape.lastLoginDateTime;
        if (shape.deleted !== undefined) doc.deleted = shape.deleted;
        return doc;
      })
    );

/** A run time paired with a document array generated around that run's cutoff. */
const reminderScenarioArb: fc.Arbitrary<{ now: Date; docs: UserDoc[] }> = fc
  .date({
    min: new Date('2020-01-01T00:00:00Z'),
    max: new Date('2035-12-31T23:59:59Z'),
    noInvalidDate: true,
  })
  .chain((now) => userDocsArb(now).map((docs) => ({ now, docs })));

/**
 * Reference selection: email present and non-null, AND lastLoginDateTime absent
 * or before the cutoff, AND not soft-deleted.
 */
const isReferenceRecipient = (doc: UserDoc, now: Date): boolean => {
  const hasEmail = doc.email !== undefined && doc.email !== null;
  const inactive =
    doc.lastLoginDateTime === undefined ||
    doc.lastLoginDateTime.getTime() < cutoffFor(now).getTime();
  return hasEmail && inactive && doc.deleted !== true;
};

const referenceRecipients = (docs: readonly UserDoc[], now: Date): UserDoc[] =>
  docs.filter((doc) => isReferenceRecipient(doc, now));

beforeEach(() => {
  vi.clearAllMocks();
  jobRunUpdateOne.mockResolvedValue(undefined);
});

describe('monthKeyOf', () => {
  it('derives a UTC-based YYYY-MM key', () => {
    expect(monthKeyOf(new Date('2026-08-14T09:00:00Z'))).toBe('2026-08');
    expect(monthKeyOf(new Date('2026-12-31T23:59:59Z'))).toBe('2026-12');
    expect(monthKeyOf(new Date('2026-01-01T00:00:00Z'))).toBe('2026-01');
  });
});

describe('runMonthlyReminder', () => {
  it('emails every inactive user and finalizes the run as completed', async () => {
    jobRunCreate.mockResolvedValue({ _id: 'run-1', status: 'running', startedAt: NOW });
    appUserFind.mockResolvedValue([
      inactiveUser('a@x.com', 'alice'),
      inactiveUser('b@x.com', 'bob'),
    ]);
    sendReminderEmail.mockResolvedValue({});

    const result = await runMonthlyReminder(NOW);

    expect(result).toEqual({ outcome: 'ran', totalFound: 2, sent: 2, failed: 0 });
    expect(jobRunCreate).toHaveBeenCalledWith({
      job: 'monthlyReminder',
      monthKey: '2026-08',
      status: 'running',
      startedAt: NOW,
    });
    expect(appUserFind).toHaveBeenCalledWith({
      email: { $exists: true, $ne: null },
      deleted: { $ne: true },
      $or: [
        { lastLoginDateTime: { $lt: expect.any(Date) } },
        { lastLoginDateTime: { $exists: false } },
      ],
    });
    expect(sendReminderEmail).toHaveBeenCalledTimes(2);
    expect(sendReminderEmail).toHaveBeenCalledWith('a@x.com', 'alice');
    expect(sendReminderEmail).toHaveBeenCalledWith('b@x.com', 'bob');
    expect(jobRunUpdateOne).toHaveBeenCalledWith(
      { _id: 'run-1' },
      expect.objectContaining({
        $set: expect.objectContaining({
          status: 'completed',
          totalFound: 2,
          sent: 2,
          failed: 0,
        }),
      })
    );
  });

  it('skips the month when the ledger already has a run record (duplicate key)', async () => {
    jobRunCreate.mockRejectedValue({ code: 11000 });
    appUserFind.mockResolvedValue([inactiveUser('a@x.com', 'alice')]);

    const result = await runMonthlyReminder(NOW);

    expect(result).toEqual({ outcome: 'skipped', totalFound: 0, sent: 0, failed: 0 });
    expect(appUserFind).not.toHaveBeenCalled();
    expect(sendReminderEmail).not.toHaveBeenCalled();
    expect(jobRunUpdateOne).not.toHaveBeenCalled();
  });

  it('counts a failed send without aborting the rest of the batch', async () => {
    jobRunCreate.mockResolvedValue({ _id: 'run-1', status: 'running', startedAt: NOW });
    appUserFind.mockResolvedValue([
      inactiveUser('a@x.com', 'alice'),
      inactiveUser('b@x.com', 'bob'),
    ]);
    sendReminderEmail.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('SMTP down'));

    const result = await runMonthlyReminder(NOW);

    expect(result).toEqual({ outcome: 'ran', totalFound: 2, sent: 1, failed: 1 });
    expect(sendReminderEmail).toHaveBeenCalledTimes(2);
    expect(jobRunUpdateOne).toHaveBeenCalledWith(
      { _id: 'run-1' },
      expect.objectContaining({
        $set: expect.objectContaining({ status: 'completed', sent: 1, failed: 1 }),
      })
    );
  });

  it('marks the run as failed and rethrows when the user query fails', async () => {
    jobRunCreate.mockResolvedValue({ _id: 'run-1', status: 'running', startedAt: NOW });
    appUserFind.mockRejectedValue(new Error('db down'));

    await expect(runMonthlyReminder(NOW)).rejects.toThrow('db down');

    expect(sendReminderEmail).not.toHaveBeenCalled();
    expect(jobRunUpdateOne).toHaveBeenCalledWith(
      { _id: 'run-1' },
      expect.objectContaining({
        $set: expect.objectContaining({ status: 'failed', errorSummary: 'db down' }),
      })
    );
  });
});

describe('soft-deleted accounts (bugfix)', () => {
  // Exploration test: fails on the unfixed recipient query, which ignores `deleted`.
  // **Validates: Requirements 2.1, 2.2**
  it('never emails a soft-deleted, long-inactive user and records an all-zero completed run', async () => {
    jobRunCreate.mockResolvedValue({ _id: 'run-1', status: 'running', startedAt: NOW });
    useUserStore([
      {
        email: 'gone@x.com',
        username: 'gone',
        lastLoginDateTime: new Date(cutoffFor(NOW).getTime() - 180 * DAY_MS),
        deleted: true,
      },
    ]);
    sendReminderEmail.mockResolvedValue({});

    const result = await runMonthlyReminder(NOW);

    expect(result).toEqual({ outcome: 'ran', totalFound: 0, sent: 0, failed: 0 });
    expect(sendReminderEmail).not.toHaveBeenCalled();
    expect(jobRunUpdateOne).toHaveBeenCalledWith(
      { _id: 'run-1' },
      expect.objectContaining({
        $set: expect.objectContaining({
          status: 'completed',
          totalFound: 0,
          sent: 0,
          failed: 0,
        }),
      })
    );
  });
});

describe('recipient selection preservation', () => {
  // Preservation tests: non-deleted documents only, so these pass before and after the fix.
  const expectCompletedTotals = (totalFound: number, sent: number, failed: number) =>
    expect(jobRunUpdateOne).toHaveBeenCalledWith(
      { _id: 'run-1' },
      expect.objectContaining({
        $set: expect.objectContaining({ status: 'completed', totalFound, sent, failed }),
      })
    );

  beforeEach(() => {
    jobRunCreate.mockResolvedValue({ _id: 'run-1', status: 'running', startedAt: NOW });
    sendReminderEmail.mockResolvedValue({});
  });

  // **Validates: Requirements 3.1**
  it('sends exactly one reminder to each non-deleted inactive user with an email', async () => {
    useUserStore([
      {
        email: 'old@x.com',
        username: 'old',
        lastLoginDateTime: new Date(cutoffFor(NOW).getTime() - 90 * DAY_MS),
        deleted: false,
      },
      { email: 'never@x.com', username: 'never' },
    ]);

    const result = await runMonthlyReminder(NOW);

    expect(result).toEqual({ outcome: 'ran', totalFound: 2, sent: 2, failed: 0 });
    expect(sendReminderEmail).toHaveBeenCalledTimes(2);
    expect(sendReminderEmail.mock.calls).toEqual(
      expect.arrayContaining([
        ['old@x.com', 'old'],
        ['never@x.com', 'never'],
      ])
    );
    expectCompletedTotals(2, 2, 0);
  });

  // **Validates: Requirements 3.2**
  it('skips users whose last login is at or after the cutoff', async () => {
    const cutoff = cutoffFor(NOW).getTime();
    useUserStore([
      { email: 'at@x.com', username: 'at', lastLoginDateTime: new Date(cutoff), deleted: false },
      { email: 'after@x.com', username: 'after', lastLoginDateTime: new Date(cutoff + 1) },
      {
        email: 'recent@x.com',
        username: 'recent',
        lastLoginDateTime: new Date(NOW.getTime() - DAY_MS),
        deleted: false,
      },
    ]);

    const result = await runMonthlyReminder(NOW);

    expect(result).toEqual({ outcome: 'ran', totalFound: 0, sent: 0, failed: 0 });
    expect(sendReminderEmail).not.toHaveBeenCalled();
    expectCompletedTotals(0, 0, 0);
  });

  // **Validates: Requirements 3.3**
  it('skips inactive users with no email field or a null email', async () => {
    useUserStore([
      { username: 'noEmail', deleted: false },
      {
        email: null,
        username: 'nullEmail',
        lastLoginDateTime: new Date(cutoffFor(NOW).getTime() - 90 * DAY_MS),
      },
    ]);

    const result = await runMonthlyReminder(NOW);

    expect(result).toEqual({ outcome: 'ran', totalFound: 0, sent: 0, failed: 0 });
    expect(sendReminderEmail).not.toHaveBeenCalled();
    expectCompletedTotals(0, 0, 0);
  });
});

describe('runMonthlyReminderCatchUp', () => {
  const twoHoursAgo = () => new Date(NOW.getTime() - 2 * 60 * 60 * 1000);
  const freshRunning = () => ({ _id: 'run-1', status: 'running', startedAt: NOW });
  const staleRunning = () => ({ _id: 'run-1', status: 'running', startedAt: twoHoursAgo() });

  it('runs the month when the ledger has no record yet', async () => {
    jobRunFindOne.mockResolvedValue(null);
    jobRunCreate.mockResolvedValue({ _id: 'run-1', status: 'running', startedAt: NOW });
    appUserFind.mockResolvedValue([]);

    const result = await runMonthlyReminderCatchUp(NOW);

    expect(result).toEqual({ outcome: 'ran', totalFound: 0, sent: 0, failed: 0 });
    expect(jobRunCreate).toHaveBeenCalled();
  });

  it('skips when the month is already completed', async () => {
    jobRunFindOne.mockResolvedValue({ _id: 'run-1', status: 'completed', startedAt: twoHoursAgo() });

    const result = await runMonthlyReminderCatchUp(NOW);

    expect(result).toEqual({ outcome: 'skipped', totalFound: 0, sent: 0, failed: 0 });
    expect(jobRunCreate).not.toHaveBeenCalled();
    expect(appUserFind).not.toHaveBeenCalled();
  });

  it('skips when another instance is currently running the month', async () => {
    jobRunFindOne.mockResolvedValue(freshRunning());

    const result = await runMonthlyReminderCatchUp(NOW);

    expect(result).toEqual({ outcome: 'skipped', totalFound: 0, sent: 0, failed: 0 });
    expect(appUserFind).not.toHaveBeenCalled();
  });

  it('retries an abandoned running record through the dedupe-safe create path', async () => {
    jobRunFindOne.mockResolvedValue(staleRunning());
    jobRunCreate.mockResolvedValue({ _id: 'run-2', status: 'running', startedAt: NOW });
    appUserFind.mockResolvedValue([inactiveUser('a@x.com', 'alice')]);

    const result = await runMonthlyReminderCatchUp(NOW);

    expect(result).toEqual({ outcome: 'ran', totalFound: 1, sent: 1, failed: 0 });
    expect(jobRunUpdateOne).toHaveBeenCalledWith(
      { _id: 'run-1' },
      expect.objectContaining({
        $set: expect.objectContaining({ status: 'failed', errorSummary: 'abandoned; retried' }),
      })
    );
    expect(jobRunCreate).toHaveBeenCalledWith(
      expect.objectContaining({ job: 'monthlyReminder', monthKey: '2026-08', status: 'running' })
    );
    expect(jobRunUpdateOne).toHaveBeenLastCalledWith(
      { _id: 'run-2' },
      expect.objectContaining({
        $set: expect.objectContaining({ status: 'completed', totalFound: 1, sent: 1, failed: 0 }),
      })
    );
  });
});

describe('property-test harness', () => {
  it('useUserStore evaluates the AppUser.find filter with MongoDB semantics', async () => {
    const cutoff = cutoffFor(NOW);
    const before: UserDoc = {
      email: 'a@x.com',
      username: 'a',
      lastLoginDateTime: new Date(cutoff.getTime() - 1),
    };
    const atCutoff: UserDoc = {
      email: 'b@x.com',
      username: 'b',
      lastLoginDateTime: cutoff,
      deleted: false,
    };
    const nullEmail: UserDoc = { email: null, username: 'c', deleted: true };
    const noEmail: UserDoc = { username: 'd' };
    useUserStore([before, atCutoff, nullEmail, noEmail]);

    const find = (filter: Query<UserDoc>) => appUserFind(filter);
    await expect(find({ lastLoginDateTime: { $lt: cutoff } })).resolves.toEqual([before]);
    await expect(find({ lastLoginDateTime: { $exists: false } })).resolves.toEqual([
      nullEmail,
      noEmail,
    ]);
    await expect(find({ email: { $exists: true, $ne: null } })).resolves.toEqual([
      before,
      atCutoff,
    ]);
    await expect(find({ deleted: { $ne: true } })).resolves.toEqual([before, atCutoff, noEmail]);
  });

  it('generates well-formed documents and applies the reference selection', () => {
    for (const { docs } of fc.sample(reminderScenarioArb, 200)) {
      const emails = docs.flatMap((doc) => (typeof doc.email === 'string' ? [doc.email] : []));
      expect(new Set(emails).size).toBe(emails.length);
      // Absent fields must be omitted keys, not `undefined` values, for `$exists` to apply.
      docs.forEach((doc) => expect(Object.values(doc)).not.toContain(undefined));
    }

    const cutoff = cutoffFor(NOW).getTime();
    const docs: UserDoc[] = [
      { email: 'a@x.com', username: 'a', lastLoginDateTime: new Date(cutoff - 1) },
      { email: 'b@x.com', username: 'b', deleted: false },
      { email: 'c@x.com', username: 'c', lastLoginDateTime: new Date(cutoff) },
      { email: null, username: 'd' },
      { username: 'e' },
      { email: 'f@x.com', username: 'f', deleted: true },
    ];
    expect(referenceRecipients(docs, NOW).map((doc) => doc.username)).toEqual(['a', 'b']);
  });
});

describe('Property 1: recipient selection equals the reference model', () => {
  // Feature: monthly-reminder-deleted-users, Property 1
  // **Validates: Requirements 2.1, 3.1, 3.2, 3.3**
  it(
    'emails exactly the reference selection and never a soft-deleted account',
    async () => {
      // Runs containing a soft-deleted account that the filter would select without
      // its `deleted` clause; guards against the property passing vacuously.
      let bugConditionRuns = 0;

      await fc.assert(
        fc.asyncProperty(reminderScenarioArb, async ({ now, docs }) => {
          // vi.clearAllMocks() runs once per test, not once per property run.
          sendReminderEmail.mockReset();
          sendReminderEmail.mockResolvedValue({});
          jobRunCreate.mockReset();
          jobRunCreate.mockResolvedValue({ _id: 'run-1', status: 'running', startedAt: now });
          jobRunUpdateOne.mockReset();
          jobRunUpdateOne.mockResolvedValue(undefined);
          useUserStore(docs);

          if (
            docs.some(
              (doc) => doc.deleted === true && isReferenceRecipient({ ...doc, deleted: false }, now)
            )
          ) {
            bugConditionRuns++;
          }

          await runMonthlyReminder(now);

          const calls = sendReminderEmail.mock.calls as [string, string][];
          const sentEmails = calls.map(([email]) => email).sort();
          const expectedEmails = referenceRecipients(docs, now)
            .map((doc) => doc.email as string)
            .sort();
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
  /** A scenario plus a send outcome per document; `true` means the send succeeds. */
  const totalsScenarioArb = reminderScenarioArb.chain(({ now, docs }) =>
    fc
      .array(fc.boolean(), { minLength: docs.length, maxLength: docs.length })
      .map((outcomes) => ({ now, docs, outcomes }))
  );

  // Feature: monthly-reminder-deleted-users, Property 2
  // **Validates: Requirements 2.2, 2.3**
  it(
    'finalizes totalFound, sent, and failed over the reference selection only',
    async () => {
      // Guards against the property passing vacuously.
      let failedSendRuns = 0; // at least one reference recipient's send fails
      let emptySelectionRuns = 0; // documents exist but none is a reference recipient
      let allInactiveDeletedRuns = 0; // empty selection while a soft-deleted account would match without its `deleted` clause

      await fc.assert(
        fc.asyncProperty(totalsScenarioArb, async ({ now, docs, outcomes }) => {
          // vi.clearAllMocks() runs once per test, not once per property run.
          jobRunCreate.mockReset();
          jobRunCreate.mockResolvedValue({ _id: 'run-1', status: 'running', startedAt: now });
          jobRunUpdateOne.mockReset();
          jobRunUpdateOne.mockResolvedValue(undefined);
          useUserStore(docs);

          // Keyed by email, not call order, so expected counts follow from the reference selection.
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
          if (
            refs.length === 0 &&
            docs.some(
              (doc) => doc.deleted === true && isReferenceRecipient({ ...doc, deleted: false }, now)
            )
          ) {
            allInactiveDeletedRuns++;
          }

          const result = await runMonthlyReminder(now);

          expect(result).toEqual({
            outcome: 'ran',
            totalFound: refs.length,
            sent: expectedSent,
            failed: expectedFailed,
          });

          const completedCalls = jobRunUpdateOne.mock.calls.filter(
            ([, update]) => update?.$set?.status === 'completed'
          );
          expect(completedCalls).toHaveLength(1);
          const [filter, update] = completedCalls[0];
          expect(filter).toEqual({ _id: 'run-1' });
          const { totalFound, sent, failed } = update.$set;
          expect(totalFound).toBe(refs.length);
          expect(sent).toBe(expectedSent);
          expect(failed).toBe(expectedFailed);
          expect(sent + failed).toBe(totalFound);
          if (refs.length === 0) {
            expect(update.$set).toMatchObject({
              status: 'completed',
              totalFound: 0,
              sent: 0,
              failed: 0,
            });
          }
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
