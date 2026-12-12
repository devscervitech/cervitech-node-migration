import { beforeEach, describe, expect, it, vi } from 'vitest';

const findOneAndUpdate = vi.hoisted(() => vi.fn());
const findOne = vi.hoisted(() => vi.fn());
const selected = vi.hoisted(() => ({ fields: [] as string[] }));
vi.mock('../../../src/models/AppUser', async (importOriginal) => ({
  default: Object.assign(
    (await importOriginal<typeof import('../../../src/models/AppUser')>()).default,
    {
      findOneAndUpdate: (...args: unknown[]) => findOneAndUpdate(...args),
      findOne: (...args: unknown[]) => findOne(...args),
    }
  ),
}));

import AppUser from '../../../src/models/AppUser';
import {
  getPostureMonitoring,
  updatePostureMonitoring,
} from '../../../src/services/appUserServices/postureMonitoring.service';

function returns(stored: unknown) {
  findOneAndUpdate.mockReturnValue({ select: () => ({ lean: async () => stored }) });
}

function stores(stored: unknown) {
  findOne.mockReturnValue({
    select: (fields: string) => {
      selected.fields.push(fields);
      return { lean: async () => stored };
    },
  });
}

beforeEach(() => {
  findOneAndUpdate.mockReset();
  findOne.mockReset();
  selected.fields = [];
});

describe('getPostureMonitoring (PUSH-01)', () => {
  it('reads only the two preference fields from the non-deleted account', async () => {
    stores({ postureMonitoringEnabled: true, timezone: 'Europe/London' });

    await expect(getPostureMonitoring('u1')).resolves.toEqual({
      postureMonitoringEnabled: true,
      timezone: 'Europe/London',
    });
    expect(findOne).toHaveBeenCalledWith({ _id: 'u1', deleted: { $ne: true } });
    expect(selected.fields).toEqual(['postureMonitoringEnabled timezone']);
  });

  it('reports disabled monitoring with its stored time zone', async () => {
    stores({ postureMonitoringEnabled: false, timezone: 'Africa/Lagos' });
    await expect(getPostureMonitoring('u1')).resolves.toEqual({ postureMonitoringEnabled: false, timezone: 'Africa/Lagos' });
  });

  it('treats a user who never set preferences as disabled with no time zone', async () => {
    stores({}); // legacy document: neither field present
    await expect(getPostureMonitoring('u1')).resolves.toEqual({ postureMonitoringEnabled: false, timezone: null });
  });

  it('returns null for a missing or deleted account', async () => {
    stores(null);
    await expect(getPostureMonitoring('u1')).resolves.toBeNull();
  });
});

describe('updatePostureMonitoring (PUSH-01)', () => {
  it('sets the opt-in and time zone on the non-deleted account', async () => {
    returns({ postureMonitoringEnabled: true, timezone: 'Africa/Lagos' });

    const result = await updatePostureMonitoring('u1', { enabled: true, timezone: 'Africa/Lagos' });

    expect(findOneAndUpdate).toHaveBeenCalledWith(
      { _id: 'u1', deleted: { $ne: true } },
      { $set: { postureMonitoringEnabled: true, timezone: 'Africa/Lagos' } },
      { new: true }
    );
    expect(result).toEqual({ postureMonitoringEnabled: true, timezone: 'Africa/Lagos' });
  });

  it('disabling without a time zone keeps the stored one and touches nothing else', async () => {
    returns({ postureMonitoringEnabled: false, timezone: 'Africa/Lagos' });

    const result = await updatePostureMonitoring('u1', { enabled: false });

    expect(findOneAndUpdate.mock.calls[0][1]).toEqual({ $set: { postureMonitoringEnabled: false } });
    expect(result).toEqual({ postureMonitoringEnabled: false, timezone: 'Africa/Lagos' });
  });

  it('returns null when no account matches', async () => {
    returns(null);
    expect(await updatePostureMonitoring('u1', { enabled: false })).toBeNull();
  });
});

describe('AppUser posture-monitoring fields', () => {
  it('defaults postureMonitoringEnabled to false and leaves timezone unset', () => {
    const user = new AppUser({ firstName: 'a', lastName: 'b', email: 'a@example.test', password: 'x', username: 'ab' });
    expect(user.postureMonitoringEnabled).toBe(false);
    expect(user.timezone).toBeUndefined();
    expect(user.lastPostureWakeSlotAt).toBeUndefined();
  });

  it('indexes only users with monitoring enabled', () => {
    const index = AppUser.schema
      .indexes()
      .find(([, options]) => options?.name === 'postureMonitoringEnabled_true');
    expect(index).toEqual([
      { postureMonitoringEnabled: 1 },
      expect.objectContaining({ partialFilterExpression: { postureMonitoringEnabled: true } }),
    ]);
  });
});
