import { describe, it, expect, vi, beforeEach } from 'vitest';

const FCM_TOKEN = 'fcm-device-token-should-never-leak';
const EXPIRY = Date.parse('2027-01-06T14:06:49.000Z');

const state = vi.hoisted(() => ({
  records: [] as any[],
  nextId: 1,
  // AppUserService still returns full profile objects internally (including
  // the FCM token); the transaction response must not pass them through.
  grant: vi.fn(async () => ({ id: 'user-a', email: 'a@example.com', FCMToken: '', hasPaid: true })),
  response: vi.fn(async () => ({ id: 'user-a', email: 'a@example.com', FCMToken: '', hasPaid: false })),
}));
vi.mock('../../src/models/TransactionRecord', () => ({
  default: class {
    static findOne = vi.fn(
      async (q: any) => state.records.find((r) => r.paymentRef === q.paymentRef) ?? null
    );
    _id: string;
    constructor(data: any) {
      Object.assign(this, data);
      this._id = `txn-${state.nextId++}`;
    }
    async save() {
      if (!state.records.includes(this)) state.records.push(this);
      return this;
    }
  },
}));
vi.mock('../../src/services/appUserServices/appUserService.service', () => ({
  AppUserService: { grantPaidEntitlement: state.grant, getAppUserResponse: state.response },
}));
vi.mock('../../src/services/googlePlay.service', () => ({
  GooglePlayService: { verifySubscriptionPurchase: vi.fn() },
}));
vi.mock('../../src/utils/logger', () => ({ logger: { warn: vi.fn() } }));
import { TransactionService } from '../../src/services/transaction.service';
import { GooglePlayService } from '../../src/services/googlePlay.service';
import { TransactionError } from '../../src/utils/transactionError';

const verifyMock = vi.mocked(GooglePlayService.verifySubscriptionPurchase);

const verification = (status: 'entitled' | 'pending' | 'not_entitled', basePlanId = 'cervitech-123') => ({
  status,
  subscriptionState:
    status === 'entitled'
      ? 'SUBSCRIPTION_STATE_ACTIVE'
      : status === 'pending'
        ? 'SUBSCRIPTION_STATE_PENDING'
        : 'SUBSCRIPTION_STATE_EXPIRED',
  expiryTimeMillis: EXPIRY,
  productId: 'cervitech_premium_01',
  basePlanId,
});

// Exactly what the mobile app sends (see subscriptionStore.js).
const payload = {
  purchaseToken: 'MixedCaseToken',
  packageName: 'com.hashnet.cervitech',
  subscriptionId: 'cervitech-123',
  amount: 2690,
  transDate: '2026-12-06T14:06:49.000Z' as unknown as Date,
};

beforeEach(() => {
  state.records.length = 0;
  state.nextId = 1;
  vi.clearAllMocks();
  state.grant.mockResolvedValue({ id: 'user-a', email: 'a@example.com', FCMToken: FCM_TOKEN, hasPaid: true });
  state.response.mockResolvedValue({ id: 'user-a', email: 'a@example.com', FCMToken: FCM_TOKEN, hasPaid: false });
  verifyMock.mockImplementation(async ({ basePlanId }) => verification('entitled', basePlanId));
});

describe('Payment review reproductions', () => {
  // Ensures legacy payment submissions without a Google Play purchase token are rejected.
  it('rejects payments without a verified purchase token', async () => {
    await expect(
      TransactionService.transactionRecords('user-a', {
        paymentRef: 'fake',
        amount: 100,
        status: 1,
        transDate: new Date(),
      })
    ).rejects.toMatchObject({
      code: 'PURCHASE_TOKEN_INVALID',
      statusCode: 400,
    });

    expect(state.grant).not.toHaveBeenCalled();
  });

  it('rejects zero and negative amounts with the correct error code', async () => {
    for (const amount of [0, -100]) {
      await expect(
        TransactionService.transactionRecords('user-a', { ...payload, amount })
      ).rejects.toMatchObject({
        code: 'TRANSACTION_AMOUNT_INVALID',
        statusCode: 400,
      });
    }

    expect(state.records).toHaveLength(0);
  });

  // Prevents a valid purchase token from being claimed by a second account.
  it('rejects a purchase owned by another account with a conflict error', async () => {
    await TransactionService.transactionRecords('user-a', payload);

    await expect(TransactionService.transactionRecords('user-b', payload)).rejects.toMatchObject({
      code: 'PURCHASE_ALREADY_OWNED',
      statusCode: 409,
    });
    expect(state.grant).toHaveBeenCalledTimes(1);
    expect(state.grant).toHaveBeenCalledWith('user-a');
  });

  it('replays mixed-case tokens without duplicates or repeated grants', async () => {
    await TransactionService.transactionRecords('user-a', payload);
    await TransactionService.transactionRecords('user-a', payload);
    expect(state.records).toHaveLength(1);
    expect(state.grant).toHaveBeenCalledTimes(1);
  });

  // An already-granted record is not granted again on replay; the response
  // reports the user's current hasPaid from the existing user lookup.
  it.each([true, false])(
    'reports the current hasPaid (%s) on replay of an already-granted purchase',
    async (currentHasPaid) => {
      await TransactionService.transactionRecords('user-a', payload);
      state.response.mockResolvedValueOnce({
        id: 'user-a',
        email: 'a@example.com',
        FCMToken: FCM_TOKEN,
        hasPaid: currentHasPaid,
      });

      const replay = await TransactionService.transactionRecords('user-a', payload);

      expect(state.grant).toHaveBeenCalledTimes(1);
      expect(state.response).toHaveBeenCalledWith('user-a');
      expect(state.records).toHaveLength(1);
      expect(replay).toMatchObject({ transactionId: 'txn-1', hasPaid: currentHasPaid });
    }
  );

  // A replay of the same token with a different (Google-verified) base plan
  // must update the stored base plan, not leave the original one in place.
  it('stores the verified base plan when the same purchase is replayed with another plan', async () => {
    verifyMock
      .mockResolvedValueOnce(verification('entitled', 'cervitech-123'))
      .mockResolvedValueOnce(verification('entitled', 'cervitech-1234'));

    const first = await TransactionService.transactionRecords('user-a', {
      ...payload,
      subscriptionId: 'cervitech-123',
    });
    expect(first).toMatchObject({ transactionId: 'txn-1', basePlanId: 'cervitech-123' });
    expect(state.records[0].subscriptionId).toBe('cervitech-123');

    state.response.mockResolvedValueOnce({
      id: 'user-a',
      email: 'a@example.com',
      FCMToken: FCM_TOKEN,
      hasPaid: true,
    });
    const replay = await TransactionService.transactionRecords('user-a', {
      ...payload,
      subscriptionId: 'cervitech-1234',
    });

    // Both requests were verified with Google, each with its own base plan.
    expect(verifyMock).toHaveBeenCalledTimes(2);
    expect(verifyMock).toHaveBeenLastCalledWith({
      packageName: 'com.hashnet.cervitech',
      basePlanId: 'cervitech-1234',
      purchaseToken: 'MixedCaseToken',
    });

    // Same record, now carrying the verified yearly plan and product.
    expect(state.records).toHaveLength(1);
    expect(state.records[0]).toMatchObject({
      appUserId: 'user-a',
      paymentRef: 'MixedCaseToken',
      status: 1,
      subscriptionId: 'cervitech-1234',
      productId: 'cervitech_premium_01',
      entitlementGranted: true,
    });

    // Idempotency: no second grant; the replay reads the current hasPaid.
    expect(state.grant).toHaveBeenCalledTimes(1);
    expect(state.grant).toHaveBeenCalledWith('user-a');
    expect(state.response).toHaveBeenCalledWith('user-a');

    expect(replay).toEqual({
      transactionId: 'txn-1',
      status: 1,
      entitlementStatus: 'entitled',
      hasPaid: true,
      productId: 'cervitech_premium_01',
      basePlanId: 'cervitech-1234',
      expiryTime: '2027-01-06T14:06:49.000Z',
    });
  });

  // Ensures whitespace around purchase identifiers is removed before
  // Google Play verification and database storage.
  it('normalizes purchase identifiers before verification and storage', async () => {
    const paddedPayload = {
      ...payload,
      purchaseToken: ' MixedCaseToken ',
      packageName: ' com.hashnet.cervitech ',
      subscriptionId: ' cervitech-123 ',
    };

    await TransactionService.transactionRecords('user-a', paddedPayload);

    expect(verifyMock).toHaveBeenCalledWith({
      packageName: 'com.hashnet.cervitech',
      basePlanId: 'cervitech-123',
      purchaseToken: 'MixedCaseToken',
    });

    expect(state.records).toHaveLength(1);
    expect(state.records[0]).toMatchObject({
      paymentRef: 'MixedCaseToken',
      purchaseToken: 'MixedCaseToken',
      packageName: 'com.hashnet.cervitech',
      subscriptionId: 'cervitech-123',
    });
  });

  it('updates pending status when verification completes', async () => {
    verifyMock.mockResolvedValueOnce(verification('pending'));
    await TransactionService.transactionRecords('user-a', payload);
    expect(state.grant).not.toHaveBeenCalled();
    await TransactionService.transactionRecords('user-a', payload);
    expect(state.grant).toHaveBeenCalledTimes(1);
    expect(state.records[0].status).toBe(1);
  });
});

describe('Successful entitlement', () => {
  it.each(['cervitech-123', 'cervitech-1234'])(
    'verifies, stores and grants a %s purchase, returning only transaction data',
    async (basePlanId) => {
      const result = await TransactionService.transactionRecords('user-a', {
        ...payload,
        subscriptionId: basePlanId,
      });

      // Submitted base plan goes to Google verification as-is.
      expect(verifyMock).toHaveBeenCalledWith({
        packageName: 'com.hashnet.cervitech',
        basePlanId,
        purchaseToken: 'MixedCaseToken',
      });

      // Record keeps the submitted base plan (audit) and the verified product.
      expect(state.records).toHaveLength(1);
      expect(state.records[0]).toMatchObject({
        appUserId: 'user-a',
        paymentRef: 'MixedCaseToken',
        status: 1,
        amount: 2690,
        subscriptionId: basePlanId,
        productId: 'cervitech_premium_01',
        entitlementGranted: true,
      });

      // hasPaid granted exactly once, for the purchasing user.
      expect(state.grant).toHaveBeenCalledTimes(1);
      expect(state.grant).toHaveBeenCalledWith('user-a');

      expect(result).toEqual({
        transactionId: 'txn-1',
        status: 1,
        entitlementStatus: 'entitled',
        hasPaid: true,
        productId: 'cervitech_premium_01',
        basePlanId,
        expiryTime: '2027-01-06T14:06:49.000Z',
      });
    }
  );

  it('never includes the FCM token or profile fields in the response', async () => {
    const first = await TransactionService.transactionRecords('user-a', payload);
    const replay = await TransactionService.transactionRecords('user-a', payload);
    verifyMock.mockResolvedValueOnce(verification('pending'));
    const pending = await TransactionService.transactionRecords('user-a', {
      ...payload,
      purchaseToken: 'other-token',
    });

    for (const response of [first, replay, pending]) {
      const body = JSON.stringify(response);
      expect(body).not.toContain(FCM_TOKEN);
      expect(response).not.toHaveProperty('FCMToken');
      expect(response).not.toHaveProperty('fcmToken');
      expect(response).not.toHaveProperty('email');
    }
  });
});

describe('No entitlement without a verified entitled state', () => {
  it.each([
    ['not_entitled', 2],
    ['pending', 0],
  ] as const)('stores a %s purchase without granting hasPaid', async (status, recordStatus) => {
    verifyMock.mockResolvedValueOnce(verification(status));

    const result = await TransactionService.transactionRecords('user-a', payload);

    expect(state.grant).not.toHaveBeenCalled();
    expect(state.records[0]).toMatchObject({ status: recordStatus });
    expect(state.records[0].entitlementGranted).toBeUndefined();
    expect(result).toMatchObject({ status: recordStatus, entitlementStatus: status, hasPaid: false });
  });

  it('does not downgrade a user who is already paid through another purchase', async () => {
    verifyMock.mockResolvedValueOnce(verification('not_entitled'));
    state.response.mockResolvedValueOnce({ id: 'user-a', email: 'a', FCMToken: FCM_TOKEN, hasPaid: true });

    const result = await TransactionService.transactionRecords('user-a', payload);

    expect(state.grant).not.toHaveBeenCalled();
    expect(result).toMatchObject({ entitlementStatus: 'not_entitled', hasPaid: true });
  });

  it.each([
    ['UNSUPPORTED_SUBSCRIPTION_ID', 400],
    ['PURCHASE_PRODUCT_MISMATCH', 400],
    ['PURCHASE_BASE_PLAN_MISMATCH', 400],
    ['GOOGLE_PLAY_PERMISSION_DENIED', 500],
    ['GOOGLE_PLAY_RATE_LIMITED', 503],
  ] as const)('stores nothing and grants nothing when verification fails with %s', async (code, statusCode) => {
    verifyMock.mockRejectedValueOnce(new TransactionError(code, 'verification failed', statusCode));

    await expect(TransactionService.transactionRecords('user-a', payload)).rejects.toMatchObject({
      code,
      statusCode,
    });

    expect(state.records).toHaveLength(0);
    expect(state.grant).not.toHaveBeenCalled();
  });
});
