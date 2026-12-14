import { beforeEach, describe, expect, it, vi } from 'vitest';

// PUSH-01: a goal cycle must produce at most one report and at most one push,
// however many processes run the summary at once. These tests run the real
// service against an in-memory store that enforces what MongoDB enforces: the
// partial unique (goalId, dateOfConcludedCycle) index on job-written reports,
// and single-document compare-and-set updates. Each database call yields first,
// so overlapping runs interleave. tests/integration/goalCycleSummary.mongo.test.ts
// repeats the overlap against a real MongoDB when one is available.

const CLAIM_INDEX = 'goalId_dateOfConcludedCycle_summary_unique';

const db = vi.hoisted(() => ({
  goals: [] as any[],
  reports: [] as any[],
  users: new Map<string, any>(),
  saveFailure: null as null | (() => unknown),
  claimRejections: 0,
  existsFilters: [] as any[],
}));
const sendPush = vi.hoisted(() => vi.fn());
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

const sameTime = (a: unknown, b: unknown) =>
  a instanceof Date && b instanceof Date && a.getTime() === b.getTime();

vi.mock('../../src/models/Goal', () => ({
  Goal: {
    find: async (criteria: { nextCycleEndsAt: { $exists: boolean; $lte?: Date } }) => {
      await tick();
      const due = criteria.nextCycleEndsAt;
      return db.goals
        .filter((g) =>
          due.$exists
            ? g.nextCycleEndsAt instanceof Date && g.nextCycleEndsAt <= due.$lte!
            : !('nextCycleEndsAt' in g)
        )
        .map((g) => ({ ...g }));
    },
    updateOne: async (filter: any, update: { $set: { nextCycleEndsAt: Date } }) => {
      await tick();
      const goal = db.goals.find((g) => g._id === filter._id);
      if (!goal) return { modifiedCount: 0 };
      const expected = filter.nextCycleEndsAt;
      const matches =
        expected === undefined ||
        (expected?.$exists === false ? !('nextCycleEndsAt' in goal) : sameTime(goal.nextCycleEndsAt, expected));
      if (!matches) return { modifiedCount: 0 };
      goal.nextCycleEndsAt = update.$set.nextCycleEndsAt;
      return { modifiedCount: 1 };
    },
  },
}));

vi.mock('../../src/models/GoalCycleCompletionReport', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/models/GoalCycleCompletionReport')>();
  const Report = vi.fn(function (this: any, fields: Record<string, unknown>) {
    Object.assign(this, fields);
    this.save = async () => {
      await tick();
      if (db.saveFailure) {
        const failure = db.saveFailure;
        db.saveFailure = null;
        throw failure();
      }
      const claimed =
        this.source === actual.GOAL_CYCLE_SUMMARY_SOURCE &&
        db.reports.some(
          (r) =>
            r.source === actual.GOAL_CYCLE_SUMMARY_SOURCE &&
            r.goalId === this.goalId &&
            sameTime(r.dateOfConcludedCycle, this.dateOfConcludedCycle)
        );
      if (claimed) {
        db.claimRejections++;
        throw Object.assign(
          new Error(`E11000 duplicate key error collection: test.goalcyclecompletionreports index: ${CLAIM_INDEX} dup key: { goalId: "g1" }`),
          { name: 'MongoServerError', code: 11000, keyPattern: { goalId: 1, dateOfConcludedCycle: 1 } }
        );
      }
      const { save: _save, ...stored } = this;
      db.reports.push(stored);
    };
  });
  // Model.exists: matches any stored report, whatever its source.
  (Report as any).exists = async (filter: any) => {
    db.existsFilters.push(filter);
    await tick();
    const found = db.reports.find(
      (r) => r.goalId === filter.goalId && sameTime(r.dateOfConcludedCycle, filter.dateOfConcludedCycle)
    );
    return found ? { _id: 'existing-report' } : null;
  };
  return { ...actual, GoalCycleCompletionReport: Report };
});

vi.mock('../../src/models/AppUser', () => ({
  default: { findById: async (id: string) => db.users.get(id) ?? null },
}));
vi.mock('../../src/models/NeckAngleRecord', () => ({
  NeckAngleRecordModel: { find: async () => [] },
}));
vi.mock('../../src/services/goalLookup.service', () => ({
  getLatestGoal: async (userId: string) => db.goals.find((g) => g.appUserId === userId) ?? null,
}));
vi.mock('../../src/services/pushNotificationDriver', () => ({
  PushNotificationDriver: { sendPushNotification: (...args: unknown[]) => sendPush(...args) },
}));

import { isGoalCycleClaimDuplicateError, runGoalCycleSummary } from '../../src/services/goalCycleSummary.service';

const NOW = new Date('2026-12-09T08:00:00Z');
const CYCLE_END = new Date('2026-12-08T23:59:59.999Z');
const NEXT_CYCLE_END = new Date('2026-12-09T23:59:59.999Z');

function seed({ withMarker = true } = {}) {
  db.goals = [
    {
      _id: 'g1',
      appUserId: 'u1',
      targetedAverageNeckAngle: 80,
      frequency: 'DAILY',
      dateSet: new Date('2026-12-01T10:00:00Z'),
      ...(withMarker && { nextCycleEndsAt: CYCLE_END }),
    },
  ];
  db.users.set('u1', { _id: 'u1', isGoalOn: true, fcmToken: 'ExponentPushToken[abc]', allowPushNotifications: true });
}

const jobReports = () => db.reports.filter((r) => r.source === 'goal-cycle-summary');

beforeEach(() => {
  db.goals = [];
  db.reports = [];
  db.users.clear();
  db.saveFailure = null;
  db.claimRejections = 0;
  db.existsFilters = [];
  sendPush.mockReset().mockResolvedValue(true);
});

describe('goal-cycle summary claim (PUSH-01)', () => {
  it('two overlapping runs produce one report, one push and one marker advance', async () => {
    seed();

    const concluded = await Promise.all([runGoalCycleSummary(NOW), runGoalCycleSummary(NOW)]);

    expect(concluded.sort()).toEqual([0, 1]);
    expect(jobReports()).toHaveLength(1);
    expect(jobReports()[0]).toMatchObject({ goalId: 'g1', dateOfConcludedCycle: CYCLE_END, complianceInPercentage: 0 });
    expect(sendPush).toHaveBeenCalledTimes(1);
    expect(sendPush).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Your goal report 🎯', channelId: 'posture-alerts' })
    );
    expect(db.goals[0].nextCycleEndsAt).toEqual(NEXT_CYCLE_END);
    // Both runs passed the pre-insert check; the unique index decided the winner.
    expect(db.claimRejections).toBe(1);
  });

  it('five overlapping runs still send once', async () => {
    seed();

    await Promise.all(Array.from({ length: 5 }, () => runGoalCycleSummary(NOW)));

    expect(db.claimRejections).toBe(4);
    expect(jobReports()).toHaveLength(1);
    expect(sendPush).toHaveBeenCalledTimes(1);
    expect(db.goals[0].nextCycleEndsAt).toEqual(NEXT_CYCLE_END);
  });

  it('claims a legacy goal (no marker) once under overlapping runs', async () => {
    seed({ withMarker: false });

    await Promise.all([runGoalCycleSummary(NOW), runGoalCycleSummary(NOW)]);

    expect(jobReports()).toHaveLength(1);
    expect(sendPush).toHaveBeenCalledTimes(1);
    expect(db.goals[0].nextCycleEndsAt).toEqual(NEXT_CYCLE_END);
  });

  it('a later run for the same cycle does nothing once the cycle is concluded', async () => {
    seed();
    await runGoalCycleSummary(NOW);

    await expect(runGoalCycleSummary(NOW)).resolves.toBe(0);

    expect(jobReports()).toHaveLength(1);
    expect(sendPush).toHaveBeenCalledTimes(1);
  });

  it('after a crash between claiming and sending, keeps the report, moves the marker on and does not send (documented tradeoff)', async () => {
    seed();
    // State left by a process that saved its report (the claim) and then
    // stopped before advancing the marker or sending the push.
    db.reports.push({
      goalId: 'g1',
      dateOfConcludedCycle: CYCLE_END,
      actualAverageNeckAngle: 0,
      complianceInPercentage: 0,
      source: 'goal-cycle-summary',
    });

    await expect(runGoalCycleSummary(NOW)).resolves.toBe(0);

    expect(jobReports()).toHaveLength(1);
    expect(sendPush).not.toHaveBeenCalled(); // that cycle's push is lost, never duplicated
    expect(db.goals[0].nextCycleEndsAt).toEqual(NEXT_CYCLE_END);
  });

  it('a legacy report without source for the due cycle: advances the marker, adds no report, sends no push', async () => {
    seed();
    // Left by the pre-PUSH-01 job: report saved (no source), then a crash
    // before Goal.nextCycleEndsAt was advanced, so the cycle still looks due.
    db.reports.push({ goalId: 'g1', dateOfConcludedCycle: CYCLE_END, actualAverageNeckAngle: 0, complianceInPercentage: 0 });

    await expect(runGoalCycleSummary(NOW)).resolves.toBe(0);

    expect(db.reports).toHaveLength(1);
    expect(db.reports[0].source).toBeUndefined();
    expect(sendPush).not.toHaveBeenCalled();
    expect(db.goals[0].nextCycleEndsAt).toEqual(NEXT_CYCLE_END);
    // The lookup is by goal and exact boundary only, never by source.
    expect(db.existsFilters[0]).toEqual({ goalId: 'g1', dateOfConcludedCycle: CYCLE_END });
  });

  it('a legacy report without source also concludes a legacy goal (no marker)', async () => {
    seed({ withMarker: false });
    db.reports.push({ goalId: 'g1', dateOfConcludedCycle: CYCLE_END, actualAverageNeckAngle: 0, complianceInPercentage: 0 });

    await Promise.all([runGoalCycleSummary(NOW), runGoalCycleSummary(NOW)]);

    expect(db.reports).toHaveLength(1);
    expect(sendPush).not.toHaveBeenCalled();
    expect(db.goals[0].nextCycleEndsAt).toEqual(NEXT_CYCLE_END);
  });

  it('a legacy report for a different cycle does not block the due cycle', async () => {
    seed();
    const previousCycleEnd = new Date('2026-12-07T23:59:59.999Z');
    db.reports.push({ goalId: 'g1', dateOfConcludedCycle: previousCycleEnd, actualAverageNeckAngle: 0, complianceInPercentage: 0 });

    await expect(runGoalCycleSummary(NOW)).resolves.toBe(1);

    expect(jobReports()).toHaveLength(1);
    expect(sendPush).toHaveBeenCalledTimes(1);
    expect(db.goals[0].nextCycleEndsAt).toEqual(NEXT_CYCLE_END);
  });

  it('does not resend when the push request fails', async () => {
    seed();
    sendPush.mockRejectedValueOnce(new Error('Expo request timed out'));

    await runGoalCycleSummary(NOW);
    await runGoalCycleSummary(NOW);

    expect(sendPush).toHaveBeenCalledTimes(1);
    expect(jobReports()).toHaveLength(1);
    expect(db.goals[0].nextCycleEndsAt).toEqual(NEXT_CYCLE_END);
  });

  it('treats other database errors as failures: no report, no marker change, no push', async () => {
    seed();
    db.saveFailure = () => Object.assign(new Error('not primary'), { name: 'MongoServerError', code: 10107 });

    await expect(runGoalCycleSummary(NOW)).resolves.toBe(0);

    expect(jobReports()).toHaveLength(0);
    expect(sendPush).not.toHaveBeenCalled();
    expect(db.goals[0].nextCycleEndsAt).toEqual(CYCLE_END); // retried on the next run
  });

  it('does not swallow a duplicate on a different index', async () => {
    seed();
    db.saveFailure = () =>
      Object.assign(new Error('E11000 duplicate key error collection: t.c index: some_other_index dup key: {}'), {
        code: 11000,
      });

    await runGoalCycleSummary(NOW);

    expect(sendPush).not.toHaveBeenCalled();
    expect(db.goals[0].nextCycleEndsAt).toEqual(CYCLE_END);
  });
});

describe('isGoalCycleClaimDuplicateError', () => {
  it('matches only the claim index', () => {
    expect(isGoalCycleClaimDuplicateError({ code: 11000, message: `index: ${CLAIM_INDEX} dup key: {}` })).toBe(true);
    expect(isGoalCycleClaimDuplicateError({ code: 11000, keyPattern: { dateOfConcludedCycle: 1, goalId: 1 } })).toBe(true);
    expect(isGoalCycleClaimDuplicateError({ code: 11000, message: 'index: goalId_1 dup key: {}' })).toBe(false);
    expect(isGoalCycleClaimDuplicateError({ code: 11000, keyPattern: { goalId: 1 } })).toBe(false);
    expect(isGoalCycleClaimDuplicateError(new Error('timeout'))).toBe(false);
  });
});
