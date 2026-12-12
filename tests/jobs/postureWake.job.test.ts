import { beforeEach, describe, expect, it, vi } from 'vitest';

// PUSH-01: the hourly data-only posture wake request. Runs the real job against
// an in-memory AppUser store whose updateOne is a single-document
// compare-and-set, as in MongoDB, and yields before each call so overlapping
// ticks interleave. The driver is a test double here; the wire payload is
// asserted in tests/services/pushNotificationDriver.test.ts.

const db = vi.hoisted(() => ({
  users: [] as any[],
  afterFind: null as null | (() => void),
}));
const sendDataOnly = vi.hoisted(() => vi.fn());
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Evaluates exactly the filter shapes the job uses. */
function matches(user: any, filter: Record<string, any>): boolean {
  return Object.entries(filter).every(([key, condition]) => {
    if (key === '$or') return (condition as any[]).some((alt) => matches(user, alt));
    const value = user[key];
    if (condition instanceof RegExp) return typeof value === 'string' && condition.test(value);
    if (condition === null) return value === null || value === undefined;
    if (typeof condition === 'object' && !(condition instanceof Date)) {
      if ('$ne' in condition) return value !== condition.$ne;
      if ('$regex' in condition) return typeof value === 'string' && condition.$regex.test(value);
      if ('$type' in condition) return typeof value === condition.$type;
      if ('$lt' in condition) return value instanceof Date && value < condition.$lt;
    }
    return value === condition;
  });
}

vi.mock('../../src/models/AppUser', () => ({
  default: {
    find: (filter: Record<string, any>) => ({
      select: () => ({
        lean: async () => {
          await tick();
          const found = db.users.filter((u) => matches(u, filter)).map((u) => ({ ...u }));
          db.afterFind?.();
          return found;
        },
      }),
    }),
    updateOne: async (filter: Record<string, any>, update: { $set: Record<string, unknown> }) => {
      await tick();
      const user = db.users.find((u) => matches(u, filter));
      if (!user) return { matchedCount: 0, modifiedCount: 0 };
      Object.assign(user, update.$set);
      return { matchedCount: 1, modifiedCount: 1 };
    },
  },
}));
vi.mock('../../src/services/pushNotificationDriver', () => ({
  PushNotificationDriver: { sendDataOnlyBatch: (...args: unknown[]) => sendDataOnly(...args) },
}));

import {
  isWithinWakeWindow,
  runPostureWakeRequests,
  wakeSlotStart,
} from '../../src/jobs/postureWake.job';

const TOKEN = (n: number) => `ExponentPushToken[device-${n}]`;

function user(n: number, overrides: Record<string, unknown> = {}) {
  return {
    _id: `u${n}`,
    fcmToken: TOKEN(n),
    timezone: 'Africa/Lagos', // UTC+1, no daylight saving
    postureMonitoringEnabled: true,
    allowPushNotifications: true,
    deleted: false,
    ...overrides,
  };
}

// 09:00 UTC is 10:00 in Lagos: inside the window.
const DAYTIME = new Date('2026-12-10T09:00:00Z');

const sentTokens = () =>
  sendDataOnly.mock.calls.flatMap(([batch]) => (batch as Array<{ to: string }>).map((m) => m.to));

beforeEach(() => {
  db.users = [];
  db.afterFind = null;
  sendDataOnly.mockReset().mockImplementation(async (batch: unknown[]) => ({
    delivered: batch.map(() => true),
    ticketIds: batch.map((_, i) => `t${i}`),
  }));
});

describe('runPostureWakeRequests (PUSH-01)', () => {
  it('sends one data-only posture-sample-request per eligible user', async () => {
    db.users = [user(1), user(2)];

    const result = await runPostureWakeRequests(DAYTIME);

    expect(result).toEqual({ inWindow: 2, claimed: 2, accepted: 2 });
    expect(sendDataOnly).toHaveBeenCalledOnce();
    expect(sendDataOnly.mock.calls[0][0]).toEqual([
      { to: TOKEN(1), data: { type: 'posture-sample-request' } },
      { to: TOKEN(2), data: { type: 'posture-sample-request' } },
    ]);
    expect(db.users.every((u) => u.lastPostureWakeSlotAt?.getTime() === DAYTIME.getTime())).toBe(true);
  });

  it.each([
    ['monitoring not enabled (default)', { postureMonitoringEnabled: undefined }],
    ['monitoring turned off', { postureMonitoringEnabled: false }],
    ['push notifications not allowed', { allowPushNotifications: false }],
    ['a soft-deleted account', { deleted: true }],
    ['no push token', { fcmToken: undefined }],
    ['a token that is not an Expo token', { fcmToken: 'fcm-raw-token' }],
    ['no time zone', { timezone: undefined }],
    ['an invalid stored time zone', { timezone: 'Mars/Olympus_Mons' }],
  ])('does not wake a user with %s', async (_label, overrides) => {
    db.users = [user(1, overrides), user(2)];

    await runPostureWakeRequests(DAYTIME);

    expect(sentTokens()).toEqual([TOKEN(2)]);
    expect(db.users[0].lastPostureWakeSlotAt).toBeUndefined();
  });

  it('does not infer consent from allowPushNotifications alone', async () => {
    db.users = [user(1, { postureMonitoringEnabled: undefined, allowPushNotifications: true })];

    const result = await runPostureWakeRequests(DAYTIME);

    expect(result.claimed).toBe(0);
    expect(sendDataOnly).not.toHaveBeenCalled();
  });

  it('wakes each user only between 08:00 and 22:00 in their own time zone', async () => {
    db.users = [
      user(1, { timezone: 'Africa/Lagos' }), // UTC+1
      user(2, { timezone: 'Europe/London' }), // UTC+0 in December
      user(3, { timezone: 'Asia/Kolkata' }), // UTC+5:30
      user(4, { timezone: 'America/New_York' }), // UTC-5 in December
    ];

    // 07:00 UTC: Lagos 08:00 (in), London 07:00 (out), Kolkata 12:30 (in), New York 02:00 (out).
    await runPostureWakeRequests(new Date('2026-12-10T07:00:00Z'));
    expect(sentTokens()).toEqual([TOKEN(1), TOKEN(3)]);

    // 21:00 UTC: Lagos 22:00 (out, window end is exclusive), London 21:00 (in),
    // Kolkata 02:30 (out), New York 16:00 (in).
    sendDataOnly.mockClear();
    await runPostureWakeRequests(new Date('2026-12-10T21:00:00Z'));
    expect(sentTokens()).toEqual([TOKEN(2), TOKEN(4)]);
  });

  it('sends nothing when no eligible user is in their daytime', async () => {
    db.users = [user(1)];

    const result = await runPostureWakeRequests(new Date('2026-12-10T03:00:00Z')); // 04:00 Lagos

    expect(result).toEqual({ inWindow: 0, claimed: 0, accepted: 0 });
    expect(sendDataOnly).not.toHaveBeenCalled();
  });

  it('sends once per user when overlapping instances run the same tick', async () => {
    db.users = [user(1), user(2), user(3)];

    const results = await Promise.all([
      runPostureWakeRequests(DAYTIME),
      runPostureWakeRequests(DAYTIME),
      runPostureWakeRequests(DAYTIME),
    ]);

    expect(results.reduce((sum, r) => sum + r.claimed, 0)).toBe(3);
    expect(sentTokens().sort()).toEqual([TOKEN(1), TOKEN(2), TOKEN(3)]);
  });

  it('sends at most once per hour slot, and again in the next slot', async () => {
    db.users = [user(1)];

    await runPostureWakeRequests(new Date('2026-12-10T09:00:00Z'));
    await runPostureWakeRequests(new Date('2026-12-10T09:20:00Z')); // same slot: a late or repeated tick
    expect(sentTokens()).toEqual([TOKEN(1)]);

    await runPostureWakeRequests(new Date('2026-12-10T10:00:00Z'));
    expect(sentTokens()).toEqual([TOKEN(1), TOKEN(1)]);
  });

  it('stops waking a user after they turn monitoring off', async () => {
    db.users = [user(1)];
    await runPostureWakeRequests(new Date('2026-12-10T09:00:00Z'));

    db.users[0].postureMonitoringEnabled = false;
    await runPostureWakeRequests(new Date('2026-12-10T10:00:00Z'));

    expect(sentTokens()).toEqual([TOKEN(1)]);
  });

  it('re-checks eligibility in the claim, so a user who opts out mid-run is not woken', async () => {
    db.users = [user(1), user(2)];
    db.afterFind = () => {
      db.users[0].postureMonitoringEnabled = false;
      db.users[1].allowPushNotifications = false;
    };

    const result = await runPostureWakeRequests(DAYTIME);

    expect(result).toMatchObject({ inWindow: 2, claimed: 0 });
    expect(sendDataOnly).not.toHaveBeenCalled();
  });

  it('does not wake a token that changed since the user was read', async () => {
    db.users = [user(1)];
    db.afterFind = () => {
      db.users[0].fcmToken = 'ExponentPushToken[new-install]';
    };

    await runPostureWakeRequests(DAYTIME);

    expect(sendDataOnly).not.toHaveBeenCalled();
  });

  it('does not wake a user whose time zone changed after candidate selection', async () => {
    // 09:00 UTC: 10:00 in Lagos (inside the window) but 04:00 in New York.
    db.users = [user(1, { timezone: 'Africa/Lagos' })];
    db.afterFind = () => {
      db.users[0].timezone = 'America/New_York';
    };

    const result = await runPostureWakeRequests(DAYTIME);

    expect(result).toEqual({ inWindow: 1, claimed: 0, accepted: 0 });
    expect(sendDataOnly).not.toHaveBeenCalled();
    expect(db.users[0].lastPostureWakeSlotAt).toBeUndefined();
  });

  it('a time zone change mid-run cancels this slot even if the new zone is also in daytime; the next run uses the new zone', async () => {
    db.users = [user(1, { timezone: 'Africa/Lagos' })];
    db.afterFind = () => {
      db.users[0].timezone = 'Europe/London'; // 09:00 there, also inside the window
      db.afterFind = null;
    };

    await runPostureWakeRequests(DAYTIME);
    expect(sendDataOnly).not.toHaveBeenCalled();

    await runPostureWakeRequests(new Date('2026-12-10T10:00:00Z'));
    expect(sentTokens()).toEqual([TOKEN(1)]);
  });

  it('does not retry in the same slot when Expo rejects or the request fails', async () => {
    db.users = [user(1)];
    sendDataOnly.mockResolvedValueOnce({ delivered: [false], ticketIds: [null] });

    const first = await runPostureWakeRequests(DAYTIME);
    await runPostureWakeRequests(new Date(DAYTIME.getTime() + 5 * 60 * 1000));

    expect(first).toEqual({ inWindow: 1, claimed: 1, accepted: 0 });
    expect(sendDataOnly).toHaveBeenCalledOnce();
  });
});

describe('wake slot and window helpers', () => {
  it('uses the start of the UTC hour as the slot', () => {
    expect(wakeSlotStart(new Date('2026-12-10T09:59:59.999Z'))).toEqual(new Date('2026-12-10T09:00:00.000Z'));
    expect(wakeSlotStart(new Date('2026-12-10T10:00:00.000Z'))).toEqual(new Date('2026-12-10T10:00:00.000Z'));
  });

  it('follows daylight saving time in the user time zone', () => {
    // 12:00 UTC is 08:00 in New York in July (EDT) but 07:00 in December (EST).
    expect(isWithinWakeWindow(new Date('2026-07-01T12:00:00Z'), 'America/New_York')).toBe(true);
    expect(isWithinWakeWindow(new Date('2026-12-01T12:00:00Z'), 'America/New_York')).toBe(false);
  });

  it('includes 08:00 and excludes 22:00', () => {
    expect(isWithinWakeWindow(new Date('2026-12-10T08:00:00Z'), 'UTC')).toBe(true);
    expect(isWithinWakeWindow(new Date('2026-12-10T07:59:00Z'), 'UTC')).toBe(false);
    expect(isWithinWakeWindow(new Date('2026-12-10T21:59:00Z'), 'UTC')).toBe(true);
    expect(isWithinWakeWindow(new Date('2026-12-10T22:00:00Z'), 'UTC')).toBe(false);
  });
});
