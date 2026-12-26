import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  schedule: vi.fn(),
  findRecords: vi.fn(),
  updateUser: vi.fn(),
  isConfigured: vi.fn(),
  verify: vi.fn(),
  grant: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('node-cron', () => ({
  default: { schedule: (...args: unknown[]) => mocks.schedule(...args) },
}));

vi.mock('../../src/models/TransactionRecord', () => ({
  default: { find: (...args: unknown[]) => mocks.findRecords(...args) },
}));

vi.mock('../../src/models/AppUser', () => ({
  default: { updateOne: (...args: unknown[]) => mocks.updateUser(...args) },
}));

vi.mock('../../src/services/googlePlay.service', () => ({
  GooglePlayService: {
    isConfigured: () => mocks.isConfigured(),
    verifySubscriptionPurchase: (...args: unknown[]) => mocks.verify(...args),
  },
}));

vi.mock('../../src/services/transaction.service', () => ({
  TransactionService: { transactionRecords: (...args: unknown[]) => mocks.grant(...args) },
}));

vi.mock('../../src/utils/logger', () => ({
  logger: {
    info: (...args: unknown[]) => mocks.info(...args),
    warn: (...args: unknown[]) => mocks.warn(...args),
    error: (...args: unknown[]) => mocks.error(...args),
  },
}));

import { startSubscriptionSyncJob } from '../../src/jobs/subscriptionSync.job';

function lapsedRecord(appUserId = 'user-1') {
  return {
    appUserId,
    packageName: 'com.hashnet.cervitech',
    subscriptionId: 'base-monthly',
    purchaseToken: 'token-1',
    amount: 1000,
    transDate: new Date('2026-01-01T00:00:00Z'),
    entitlementGranted: true,
    status: 'Completed',
    save: vi.fn().mockResolvedValue(undefined),
  };
}

async function runJob(): Promise<void> {
  startSubscriptionSyncJob();
  const callback = mocks.schedule.mock.calls[0][1] as () => Promise<void>;
  await callback();
}

describe('subscription sync job', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isConfigured.mockReturnValue(true);
    mocks.verify.mockResolvedValue({ status: 'expired' });
  });

  it('revokes and logs when the user was still marked paid', async () => {
    mocks.findRecords.mockResolvedValue([lapsedRecord()]);
    mocks.updateUser.mockResolvedValue({ modifiedCount: 1 });

    await runJob();

    expect(mocks.updateUser).toHaveBeenCalledTimes(1);
    const revokedLogs = mocks.info.mock.calls.filter(c => String(c[0]).startsWith('Revoked hasPaid'));
    expect(revokedLogs).toHaveLength(1);
    expect(mocks.info).toHaveBeenCalledWith(
      expect.stringContaining('1 user(s) revoked out of 1 checked')
    );
  });

  it('does not re-log a revoke for a user already marked unpaid', async () => {
    mocks.findRecords.mockResolvedValue([lapsedRecord()]);
    // No document matches the guarded filter, so nothing was changed.
    mocks.updateUser.mockResolvedValue({ modifiedCount: 0 });

    await runJob();

    const revokedLogs = mocks.info.mock.calls.filter(c => String(c[0]).startsWith('Revoked hasPaid'));
    expect(revokedLogs).toHaveLength(0);
    expect(mocks.info).toHaveBeenCalledWith(
      expect.stringContaining('0 user(s) revoked out of 1 checked')
    );
  });

  it('scopes the update to users not already revoked', async () => {
    mocks.findRecords.mockResolvedValue([lapsedRecord('user-42')]);
    mocks.updateUser.mockResolvedValue({ modifiedCount: 0 });

    await runJob();

    expect(mocks.updateUser).toHaveBeenCalledWith(
      { _id: 'user-42', hasPaid: { $ne: false } },
      { $set: { hasPaid: false } }
    );
  });

  it('never revokes when a Play verification call fails', async () => {
    mocks.findRecords.mockResolvedValue([lapsedRecord()]);
    mocks.verify.mockRejectedValue(new Error('Play API unavailable'));

    await runJob();

    expect(mocks.updateUser).not.toHaveBeenCalled();
  });

  it('does not revoke a user holding one entitled subscription', async () => {
    mocks.findRecords.mockResolvedValue([lapsedRecord(), lapsedRecord()]);
    mocks.verify
      .mockResolvedValueOnce({ status: 'expired' })
      .mockResolvedValueOnce({ status: 'entitled' });

    await runJob();

    expect(mocks.updateUser).not.toHaveBeenCalled();
  });
});
