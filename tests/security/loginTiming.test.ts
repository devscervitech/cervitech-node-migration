import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import bcrypt from 'bcrypt';
import mongoose from 'mongoose';

// Pass-through wrapper: the real dummy verification (real bcrypt work) still
// runs, and the calls can be asserted.
vi.mock('../../src/utils/password.util', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/password.util')>();
  return {
    ...actual,
    performDummyPasswordVerification: vi.fn(actual.performDummyPasswordVerification),
  };
});
vi.mock('../../src/services/goalLookup.service', () => ({
  getLatestGoal: vi.fn(async () => null),
}));

import AppUser from '../../src/models/AppUser';
import { AuthService } from '../../src/services/auth.service';
import { HashUtil } from '../../src/utils/hash';
import { TokenUtil } from '../../src/utils/token.util';
import {
  performDummyPasswordVerification,
  verifyPasswordInput,
} from '../../src/utils/password.util';
import { MOBILE_CHANNEL } from '../../src/enums/mobileChannel';

const PASSWORD = 'StrongPass1!';
const SPACED_PASSWORD = 'Strong Pass1!';
// Low cost keeps the suite fast; the production dummy hash is cost 10, like HashUtil.hash.
const PASSWORD_HASH = bcrypt.hashSync(PASSWORD, 4);
const GENERIC_FAILURE = { success: false, message: 'Invalid email/username or password.' };

function storedUser(overrides: Record<string, unknown> = {}) {
  return AppUser.hydrate({
    _id: new mongoose.Types.ObjectId(),
    firstName: 'Ada',
    lastName: 'Lovelace',
    email: 'ada@example.com',
    username: 'ada123',
    password: PASSWORD_HASH,
    prompt: 5,
    deleted: false,
    ...overrides,
  });
}

function login(password = PASSWORD) {
  return AuthService.authenticatev1({
    emailOrUsername: 'ada123',
    password,
    mobileChannel: MOBILE_CHANNEL.WEB,
  });
}

let compare: MockInstance<typeof HashUtil.compare>;

beforeEach(() => {
  vi.mocked(performDummyPasswordVerification).mockClear();
  compare = vi.spyOn(HashUtil, 'compare');
});

afterEach(() => vi.restoreAllMocks());

describe('performDummyPasswordVerification', () => {
  it('does as many bcrypt comparisons as a failed verifyPasswordInput, and never authorizes', async () => {
    const cases: Array<[string, string]> = [
      [PASSWORD, PASSWORD], // normalized input only: 1 comparison
      [PASSWORD, SPACED_PASSWORD], // legacy input differs: 2 comparisons
    ];
    for (const [password, legacyInput] of cases) {
      compare.mockClear();
      await verifyPasswordInput(password, PASSWORD_HASH.replace(/.$/, 'x'), legacyInput);
      const realCount = compare.mock.calls.length;

      compare.mockClear();
      await expect(performDummyPasswordVerification(password, legacyInput)).resolves.toBeUndefined();
      expect(compare.mock.calls.length).toBe(realCount);
    }
  });

  it('does no work for an empty password, matching verifyPasswordInput', async () => {
    await performDummyPasswordVerification('   ');
    expect(compare).not.toHaveBeenCalled();
  });
});

describe('AuthService.authenticatev1 timing-safe failures', () => {
  it('unknown account: runs dummy verification and returns the generic error', async () => {
    vi.spyOn(AppUser, 'findOne').mockResolvedValue(null as any);

    const result = await login();

    expect(result).toEqual(GENERIC_FAILURE);
    expect(performDummyPasswordVerification).toHaveBeenCalledOnce();
    expect(performDummyPasswordVerification).toHaveBeenCalledWith(PASSWORD, PASSWORD);
    expect(compare).toHaveBeenCalledOnce();
  });

  it('deleted account: runs dummy verification, never checks the real hash, and returns the same error', async () => {
    const user = storedUser({ deleted: true });
    vi.spyOn(AppUser, 'findOne').mockResolvedValue(user as any);
    const save = vi.spyOn(user, 'save');

    // Correct password: a deleted account must still fail identically.
    const result = await login();

    expect(result).toEqual(GENERIC_FAILURE);
    expect(performDummyPasswordVerification).toHaveBeenCalledOnce();
    expect(compare.mock.calls.some(([, hash]) => hash === PASSWORD_HASH)).toBe(false);
    expect(save).not.toHaveBeenCalled();
  });

  it('account without a stored hash: runs dummy verification instead of failing with a 500', async () => {
    vi.spyOn(AppUser, 'findOne').mockResolvedValue(storedUser({ password: undefined }) as any);

    await expect(login()).resolves.toEqual(GENERIC_FAILURE);
    expect(performDummyPasswordVerification).toHaveBeenCalledOnce();
  });

  it('wrong password: returns the same generic error from the real check, without dummy work', async () => {
    const user = storedUser();
    vi.spyOn(AppUser, 'findOne').mockResolvedValue(user as any);
    const save = vi.spyOn(user, 'save');

    const result = await login('WrongPass1!');

    expect(result).toEqual(GENERIC_FAILURE);
    expect(performDummyPasswordVerification).not.toHaveBeenCalled();
    expect(compare.mock.calls.every(([, hash]) => hash === PASSWORD_HASH)).toBe(true);
    expect(save).not.toHaveBeenCalled();
  });

  it('an unknown account does the same number of bcrypt comparisons as a wrong password', async () => {
    for (const typed of [PASSWORD, SPACED_PASSWORD]) {
      vi.spyOn(AppUser, 'findOne').mockResolvedValueOnce(null as any);
      compare.mockClear();
      await login(typed);
      const unknownCount = compare.mock.calls.length;

      vi.spyOn(AppUser, 'findOne').mockResolvedValueOnce(storedUser({ password: bcrypt.hashSync('Other1!pass', 4) }) as any);
      compare.mockClear();
      await login(typed);
      const wrongPasswordCount = compare.mock.calls.length;

      expect(unknownCount).toBeGreaterThan(0);
      expect(unknownCount).toBe(wrongPasswordCount);
    }
  });
});

describe('AuthService.authenticatev1 success is unchanged', () => {
  it('signs in with the correct password, saves only modified paths and returns a token', async () => {
    const user = storedUser();
    vi.spyOn(AppUser, 'findOne').mockResolvedValue(user as any);
    const save = vi.spyOn(user, 'save').mockResolvedValue(user as any);
    vi.spyOn(TokenUtil, 'generateAppUserToken').mockReturnValue('signed-token');

    const result = await login();

    expect(result.success).toBe(true);
    expect(result.message).toBe('Authentication successful');
    expect((result as any).data).toMatchObject({
      username: 'ada123',
      email: 'ada@example.com',
      token: 'signed-token',
      currentTargetedAverageNeckAngle: 0,
    });
    expect(performDummyPasswordVerification).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledWith({ validateModifiedOnly: true });
    expect(user.mobileChannel).toBe(MOBILE_CHANNEL.WEB);
    expect(user.lastLoginDateTime).toBeInstanceOf(Date);
  });
});
