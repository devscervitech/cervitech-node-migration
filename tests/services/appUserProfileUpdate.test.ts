import { afterEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import AppUser from '../../src/models/AppUser';
import { AppUserService } from '../../src/services/appUserServices/appUserService.service';

afterEach(() => vi.restoreAllMocks());

const USER_ID = new mongoose.Types.ObjectId();

/** A row written before B17: hydrate() loads it as stored, without running setters. */
function legacyUser() {
  return AppUser.hydrate({
    _id: USER_ID,
    firstName: 'Ada',
    lastName: 'Lovelace',
    email: ' Legacy@Example.com ',
    username: 'Legacy123 ',
    password: 'hash',
    prompt: 5,
  });
}

function stubLookup(user: ReturnType<typeof legacyUser>, conflict: unknown = null) {
  vi.spyOn(AppUser, 'findById').mockResolvedValue(user as any);
  const exists = vi.spyOn(AppUser, 'exists').mockResolvedValue(conflict as any);
  const save = vi.spyOn(user, 'save').mockResolvedValue(user as any);
  return { exists, save };
}

describe('AppUserService.updateUser (B17)', () => {
  it('does not rewrite legacy username or email during an unrelated profile change', async () => {
    const user = legacyUser();
    expect(user.username).toBe('Legacy123 ');
    const { exists, save } = stubLookup(user);

    await AppUserService.updateUser(String(USER_ID), { firstName: 'Augusta' });

    expect(exists).not.toHaveBeenCalled();
    expect(save).toHaveBeenCalledOnce();
    expect(user.firstName).toBe('Augusta');
    expect(user.isModified('username')).toBe(false);
    expect(user.isModified('email')).toBe(false);
    expect(user.username).toBe('Legacy123 ');
    expect(user.email).toBe(' Legacy@Example.com ');
  });

  it('normalizes a supplied username through the model setters and checks it for conflicts', async () => {
    const user = legacyUser();
    const { exists, save } = stubLookup(user);

    await AppUserService.updateUser(String(USER_ID), { username: ' NewName1 ' });

    expect(exists).toHaveBeenCalledWith({
      $or: [{ username: ' NewName1 ' }],
      _id: { $ne: user._id },
    });
    expect(save).toHaveBeenCalledOnce();
    expect(user.username).toBe('newname1');
    expect(user.isModified('email')).toBe(false);
  });

  it('refuses a username or email already used by another account without saving', async () => {
    const user = legacyUser();
    const { save } = stubLookup(user, { _id: new mongoose.Types.ObjectId() });

    await expect(
      AppUserService.updateUser(String(USER_ID), { email: 'taken@example.com' })
    ).rejects.toMatchObject({ code: 'PROFILE_CONFLICT' });
    expect(save).not.toHaveBeenCalled();
  });
});
