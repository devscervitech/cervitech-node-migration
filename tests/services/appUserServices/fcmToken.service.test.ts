import { beforeEach, describe, expect, it, vi } from 'vitest';

// PUSH-01: PUT /users/me/fcm-token stores one token per user. A new token
// replaces the previous one; nothing is appended.

const findOne = vi.hoisted(() => vi.fn());
vi.mock('../../../src/models/AppUser', () => ({
  default: { findOne: (...args: unknown[]) => findOne(...args) },
}));

import { FCMTokenService } from '../../../src/services/appUserServices/fcmToken.service';

function storedUser(fields: Record<string, unknown>) {
  const user: Record<string, any> = {
    _id: 'u1',
    username: 'user1',
    email: 'user1@example.test',
    firstName: 'User',
    lastName: 'One',
    dateRegistered: new Date('2026-01-01T00:00:00Z'),
    lastLoginDateTime: new Date('2026-12-01T00:00:00Z'),
    ...fields,
  };
  user.save = vi.fn(async () => user);
  findOne.mockReturnValue({ exec: async () => user });
  return user;
}

beforeEach(() => findOne.mockReset());

describe('FCMTokenService.updateFCMToken', () => {
  it('replaces the previous token with the new one on the authenticated user', async () => {
    const user = storedUser({ fcmToken: 'ExponentPushToken[old-install]', allowPushNotifications: true });

    await FCMTokenService.updateFCMToken({ _id: 'u1', fcmToken: 'ExponentPushToken[new-install]' });

    expect(findOne).toHaveBeenCalledWith({ _id: 'u1' });
    expect(user.fcmToken).toBe('ExponentPushToken[new-install]');
    expect(typeof user.fcmToken).toBe('string'); // a single value, never a list
    expect(user.save).toHaveBeenCalledOnce();
  });

  it('leaves allowPushNotifications unchanged', async () => {
    const user = storedUser({ fcmToken: 'ExponentPushToken[old]', allowPushNotifications: false });

    await FCMTokenService.updateFCMToken({ _id: 'u1', fcmToken: 'ExponentPushToken[new]' });

    expect(user.allowPushNotifications).toBe(false);
  });

  it('stores a token on a user whose previous token was cleared as invalid', async () => {
    const user = storedUser({ allowPushNotifications: true }); // fcmToken unset by clearInvalidToken

    await FCMTokenService.updateFCMToken({ _id: 'u1', fcmToken: 'ExponentPushToken[fresh]' });

    expect(user.fcmToken).toBe('ExponentPushToken[fresh]');
  });
});
