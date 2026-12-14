// EMAIL-02: lastSeenAt is the reminder job's activity signal. These cover the
// write (recordAppUserActivity), its throttle (isLastSeenStale), the middleware
// that calls it on authenticated requests, and the signup/login stamps.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import type { Response } from 'express';

const h = vi.hoisted(() => ({
  verifyUserTokenWithAccount: vi.fn(),
}));

vi.mock('../../src/utils/token.util', () => {
  class InvalidTokenError extends Error {}
  return {
    InvalidTokenError,
    isUserTokenRole: (role: string) => ['APP_USER', 'BACKOFFICE_USER'].includes(role),
    TokenUtil: { verifyUserTokenWithAccount: h.verifyUserTokenWithAccount },
  };
});
vi.mock('../../src/models/TokenBlacklist', () => ({ default: { findOne: vi.fn(async () => null) } }));

import AppUser from '../../src/models/AppUser';
import { authenticateJWT, type AuthenticatedRequest } from '../../src/middlewares/auth.middleware';
import * as activity from '../../src/services/appUserServices/activity.service';
import {
  LAST_SEEN_STAMP_INTERVAL_MS,
  isLastSeenStale,
  recordAppUserActivity,
} from '../../src/services/appUserServices/activity.service';

const NOW = new Date('2026-08-14T09:00:00Z');

afterEach(() => vi.restoreAllMocks());

describe('isLastSeenStale', () => {
  it('is stale when missing, invalid, or at least the stamp interval old', () => {
    expect(isLastSeenStale(undefined, NOW)).toBe(true);
    expect(isLastSeenStale(null, NOW)).toBe(true);
    expect(isLastSeenStale(new Date('nope'), NOW)).toBe(true);
    expect(isLastSeenStale(new Date(NOW.getTime() - LAST_SEEN_STAMP_INTERVAL_MS), NOW)).toBe(true);
  });

  it('is fresh inside the stamp interval', () => {
    expect(isLastSeenStale(new Date(NOW.getTime() - LAST_SEEN_STAMP_INTERVAL_MS + 1), NOW)).toBe(false);
    expect(isLastSeenStale(NOW, NOW)).toBe(false);
  });
});

describe('recordAppUserActivity', () => {
  beforeEach(() => {
    vi.spyOn(mongoose.connection, 'readyState', 'get').mockReturnValue(1 as any);
  });

  it('stamps lastSeenAt and clears the dormancy counter with a throttled conditional update', async () => {
    const updateOne = vi.spyOn(AppUser, 'updateOne').mockResolvedValue({ matchedCount: 1 } as any);

    await recordAppUserActivity('user-1', NOW);

    const threshold = new Date(NOW.getTime() - LAST_SEEN_STAMP_INTERVAL_MS);
    expect(updateOne).toHaveBeenCalledWith(
      {
        _id: 'user-1',
        $or: [{ lastSeenAt: { $lt: threshold } }, { lastSeenAt: { $exists: false } }, { lastSeenAt: null }],
      },
      { $set: { lastSeenAt: NOW, reminderEmailCount: 0 } }
    );
  });

  it('never throws when the write fails', async () => {
    vi.spyOn(AppUser, 'updateOne').mockRejectedValue(new Error('db down'));
    await expect(recordAppUserActivity('user-1', NOW)).resolves.toBeUndefined();
  });

  it('does nothing when MongoDB is not connected', async () => {
    vi.spyOn(mongoose.connection, 'readyState', 'get').mockReturnValue(0 as any);
    const updateOne = vi.spyOn(AppUser, 'updateOne');
    await recordAppUserActivity('user-1', NOW);
    expect(updateOne).not.toHaveBeenCalled();
  });
});

describe('authenticateJWT activity stamp', () => {
  function run(account: Record<string, unknown>) {
    h.verifyUserTokenWithAccount.mockResolvedValueOnce({
      payload: { userId: account.userId, role: account.role },
      account,
    });
    const req = { headers: { authorization: 'Bearer token' } } as unknown as AuthenticatedRequest;
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() } as unknown as Response;
    const next = vi.fn();
    return { promise: authenticateJWT(req, res, next), next, res };
  }

  it('records activity for an app user whose lastSeenAt is stale', async () => {
    const record = vi.spyOn(activity, 'recordAppUserActivity').mockResolvedValue();
    const { promise, next } = run({ role: 'APP_USER', userId: 'u1', lastSeenAt: new Date(Date.now() - 2 * LAST_SEEN_STAMP_INTERVAL_MS) });
    await promise;
    expect(next).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledWith('u1');
  });

  it('records activity for an app user with no lastSeenAt yet', async () => {
    const record = vi.spyOn(activity, 'recordAppUserActivity').mockResolvedValue();
    const { promise } = run({ role: 'APP_USER', userId: 'u1' });
    await promise;
    expect(record).toHaveBeenCalledWith('u1');
  });

  it('skips the write when lastSeenAt is fresh (no extra query on most requests)', async () => {
    const record = vi.spyOn(activity, 'recordAppUserActivity').mockResolvedValue();
    const { promise, next } = run({ role: 'APP_USER', userId: 'u1', lastSeenAt: new Date() });
    await promise;
    expect(next).toHaveBeenCalledOnce();
    expect(record).not.toHaveBeenCalled();
  });

  it('never stamps back-office users', async () => {
    const record = vi.spyOn(activity, 'recordAppUserActivity').mockResolvedValue();
    const { promise, next } = run({ role: 'BACKOFFICE_USER', userId: 'b1', accessLevel: 'ADMIN', readOnly: false });
    await promise;
    expect(next).toHaveBeenCalledOnce();
    expect(record).not.toHaveBeenCalled();
  });

  it('does not wait on the stamp: the request proceeds even if the write never settles', async () => {
    vi.spyOn(activity, 'recordAppUserActivity').mockReturnValue(new Promise<void>(() => {}));
    const { promise, next } = run({ role: 'APP_USER', userId: 'u1' });
    await promise;
    expect(next).toHaveBeenCalledOnce();
  });
});
