import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import jwt from 'jsonwebtoken';
import AppUser from '../../src/models/AppUser';
import BackofficeUser from '../../src/models/BackOfficeUser';
import TokenBlacklist from '../../src/models/TokenBlacklist';
import { AuthService } from '../../src/services/auth.service';
import BackofficeUserService from '../../src/services/backofficeuser.service';
import { InvalidTokenError, TokenUtil } from '../../src/utils/token.util';
import { HashUtil } from '../../src/utils/hash';

// SEC-29 against REAL MongoDB. The route tests use in-memory stores, which can
// only mirror the write guard; this proves the guard itself. In particular,
// MongoDB's $inc would turn a stored -1 into 0 and revive every old session
// (effective version 0), so the guard must refuse that write in the database.
//
// Accounts are inserted through the raw collection so malformed values reach
// the database exactly as stored, without Mongoose casting them first.
//
// It needs a mongod reachable at the URI below. When that is unavailable (e.g.
// CI without a database) every test skips gracefully instead of hard-failing.

const MONGO_URI = 'mongodb://127.0.0.1:27099';
const DB_NAME = `itest_sec29_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const APP_SECRET = 'sec29-itest-app-secret';
const SECRET_NAMES = ['APP_USER_JWT_SECRET', 'BACKOFFICE_JWT_SECRET', 'GENERAL_TOKEN_SECRET'] as const;
const savedEnv: Record<string, string | undefined> = {};

let mongoReady = false;
// Real database round trips plus bcrypt can exceed Vitest's default 5s test and
// 10s hook timeouts when the full suite saturates the CPU; that must not turn
// into a failure. Without a database, connect still gives up after 3s.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

beforeAll(async () => {
  for (const name of SECRET_NAMES) savedEnv[name] = process.env[name];
  process.env.APP_USER_JWT_SECRET = APP_SECRET;
  process.env.BACKOFFICE_JWT_SECRET = 'sec29-itest-office-secret';
  process.env.GENERAL_TOKEN_SECRET = 'sec29-itest-general-secret';
  try {
    await mongoose.connect(MONGO_URI, { dbName: DB_NAME, serverSelectionTimeoutMS: 3000 });
    await TokenBlacklist.init();
    mongoReady = true;
  } catch (error) {
    // Leave mongoReady false; every test skips. Never hard-fail on a missing DB.
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`Skipping SEC-29 integration tests: MongoDB unreachable at ${MONGO_URI} (${message}).`);
    try {
      await mongoose.disconnect();
    } catch {
      // ignore
    }
  }
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (!mongoReady) return;
  await AppUser.collection.deleteMany({});
  await BackofficeUser.collection.deleteMany({});
  await TokenBlacklist.collection.deleteMany({});
});

afterAll(async () => {
  for (const name of SECRET_NAMES) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  if (!mongoReady) return;
  await mongoose.connection.dropDatabase();
  await mongoose.disconnect();
});

const NO_VERSION = Symbol('absent');
const NEW_PASSWORD = 'NewPass2!';

async function insertAppUser(tokenVersion: unknown) {
  const _id = new mongoose.Types.ObjectId();
  await AppUser.collection.insertOne({
    _id,
    username: `user-${_id}`,
    email: `${_id}@example.com`,
    password: 'old-hash',
    deleted: false,
    ...(tokenVersion === NO_VERSION ? {} : { tokenVersion }),
  });
  return _id;
}

async function insertOfficeUser(tokenVersion: unknown) {
  const _id = new mongoose.Types.ObjectId();
  await BackofficeUser.collection.insertOne({
    _id,
    username: `office-${_id}`,
    email: `${_id}@example.com`,
    password: 'old-hash',
    accessLevel: 'ADMIN',
    readOnly: false,
    ...(tokenVersion === NO_VERSION ? {} : { tokenVersion }),
  });
  return _id;
}

const raw = (model: typeof AppUser | typeof BackofficeUser, _id: mongoose.Types.ObjectId) =>
  model.collection.findOne({ _id });

const CURRENT = 'CurrentPass1!';
const LEGACY = 'Legacy Pass1!'; // hashed before whitespace normalization: rehashed at login

/** A complete account that can sign in through the real login services. */
async function insertLoginableAppUser(password: string, tokenVersion: unknown = NO_VERSION) {
  const _id = new mongoose.Types.ObjectId();
  await AppUser.collection.insertOne({
    _id,
    username: `user-${_id}`,
    email: `${_id}@example.com`,
    firstName: 'App',
    lastName: 'User',
    password: await HashUtil.hash(password),
    deleted: false,
    dateRegistered: new Date('2026-01-01T00:00:00Z'),
    ...(tokenVersion === NO_VERSION ? {} : { tokenVersion }),
  });
  return _id;
}

async function insertLoginableOfficeUser(password: string, tokenVersion: unknown = NO_VERSION) {
  const _id = new mongoose.Types.ObjectId();
  await BackofficeUser.collection.insertOne({
    _id,
    username: `office-${_id}`,
    email: `${_id}@example.com`,
    firstName: 'Office',
    lastName: 'User',
    password: await HashUtil.hash(password),
    accessLevel: 'ADMIN',
    readOnly: false,
    ...(tokenVersion === NO_VERSION ? {} : { tokenVersion }),
  });
  return _id;
}

/** Real app-user login; `model.password` is the raw input, so legacy hashes verify. */
const appLogin = (id: mongoose.Types.ObjectId, password: string) =>
  AuthService.authenticatev1({ emailOrUsername: `user-${id}`, password, mobileChannel: 3 } as any);

const officeLogin = (id: mongoose.Types.ObjectId, password: string) =>
  BackofficeUserService.loginService(`office-${id}`, password);

/**
 * Deterministic interleaving: right after the login verifies the password
 * against its account snapshot, `duringPause` runs to completion before the
 * login continues.
 */
function pauseAfterPasswordVerified(duringPause: () => Promise<unknown>) {
  const realCompare = HashUtil.compare.bind(HashUtil);
  const state = { paused: false };
  vi.spyOn(HashUtil, 'compare').mockImplementation(async (plain: string, hash: string) => {
    const matched = await realCompare(plain, hash);
    if (matched && !state.paused) {
      state.paused = true;
      await duringPause();
    }
    return matched;
  });
  return state;
}

const claimOf = (token: string) => (jwt.decode(token) as Record<string, unknown>).tokenVersion;

/** A session token without a tokenVersion claim: effective version 0. */
const legacyAppToken = (id: mongoose.Types.ObjectId) =>
  jwt.sign({ userId: String(id), role: 'APP_USER' }, APP_SECRET, { expiresIn: '2h' });

const appReset = (id: mongoose.Types.ObjectId) =>
  AuthService.resetPassword({ token: TokenUtil.generateToken(String(id), 'password_reset'), newPassword: NEW_PASSWORD });
const officeReset = (id: mongoose.Types.ObjectId) =>
  BackofficeUserService.resetPassword(
    TokenUtil.generateToken(String(id), 'password_reset', undefined, 'BACKOFFICE_USER'),
    NEW_PASSWORD
  );

describe('the password write increments valid versions atomically', () => {
  for (const [label, stored, expected] of [
    ['absent', NO_VERSION, 1],
    ['0', 0, 1],
    ['5', 5, 6],
  ] as Array<[string, unknown, number]>) {
    it(`app-user reset: ${label} becomes ${expected} together with the new password`, async (ctx) => {
      ctx.skip(!mongoReady, `MongoDB unreachable at ${MONGO_URI}`);
      const id = await insertAppUser(stored);

      await expect(appReset(id)).resolves.toMatchObject({ success: true });

      const doc = await raw(AppUser, id);
      expect(doc?.tokenVersion).toBe(expected);
      expect(await HashUtil.compare(NEW_PASSWORD, doc?.password)).toBe(true);
    });

    it(`back-office reset: ${label} becomes ${expected} together with the new password`, async (ctx) => {
      ctx.skip(!mongoReady, `MongoDB unreachable at ${MONGO_URI}`);
      const id = await insertOfficeUser(stored);

      await expect(officeReset(id)).resolves.toMatchObject({ success: true });

      const doc = await raw(BackofficeUser, id);
      expect(doc?.tokenVersion).toBe(expected);
      expect(await HashUtil.compare(NEW_PASSWORD, doc?.password)).toBe(true);
    });
  }

  it('revokes a pre-reset session and accepts one issued afterwards', async (ctx) => {
    ctx.skip(!mongoReady, `MongoDB unreachable at ${MONGO_URI}`);
    const id = await insertAppUser(NO_VERSION);
    const before = legacyAppToken(id);
    await expect(TokenUtil.verifyUserToken(before)).resolves.toMatchObject({ userId: String(id) });

    await appReset(id);

    await expect(TokenUtil.verifyUserToken(before)).rejects.toBeInstanceOf(InvalidTokenError);
    const login = await appLogin(id, NEW_PASSWORD);
    const fresh = login.data!.token;
    expect(claimOf(fresh)).toBe(1);
    await expect(TokenUtil.verifyUserToken(fresh)).resolves.toMatchObject({ userId: String(id) });
  });
});

describe('malformed stored versions refuse the whole write', () => {
  const MALFORMED: Array<[string, unknown]> = [
    ['-1', -1],
    ['1.5', 1.5],
    ['the string "0"', '0'],
    ['null', null],
    ['true', true],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['MAX_SAFE_INTEGER (cannot be incremented safely)', Number.MAX_SAFE_INTEGER],
  ];

  for (const [label, stored] of MALFORMED) {
    it(`app-user reset leaves password and version untouched for ${label}`, async (ctx) => {
      ctx.skip(!mongoReady, `MongoDB unreachable at ${MONGO_URI}`);
      const id = await insertAppUser(stored);

      await expect(appReset(id)).rejects.toThrow('Password reset failed. Please request a new reset code.');

      const doc = await raw(AppUser, id);
      expect(doc?.password).toBe('old-hash');
      expect(Object.is(doc?.tokenVersion, stored)).toBe(true);
    });

    it(`back-office reset leaves password and version untouched for ${label}`, async (ctx) => {
      ctx.skip(!mongoReady, `MongoDB unreachable at ${MONGO_URI}`);
      const id = await insertOfficeUser(stored);

      await expect(officeReset(id)).rejects.toThrow('Invalid or expired token');

      const doc = await raw(BackofficeUser, id);
      expect(doc?.password).toBe('old-hash');
      expect(Object.is(doc?.tokenVersion, stored)).toBe(true);
    });
  }

  it('never turns a stored -1 into 0, so an old version-0 session stays rejected', async (ctx) => {
    ctx.skip(!mongoReady, `MongoDB unreachable at ${MONGO_URI}`);
    const id = await insertAppUser(-1);
    const legacy = legacyAppToken(id);
    await expect(TokenUtil.verifyUserToken(legacy)).rejects.toBeInstanceOf(InvalidTokenError);

    await expect(appReset(id)).rejects.toThrow();
    await expect(appReset(id)).rejects.toThrow();

    expect((await raw(AppUser, id))?.tokenVersion).toBe(-1);
    await expect(TokenUtil.verifyUserToken(legacy)).rejects.toBeInstanceOf(InvalidTokenError);
  });

  it('change-password uses the same guard (back-office)', async (ctx) => {
    ctx.skip(!mongoReady, `MongoDB unreachable at ${MONGO_URI}`);
    const _id = new mongoose.Types.ObjectId();
    await BackofficeUser.collection.insertOne({
      _id,
      username: `office-${_id}`,
      email: `${_id}@example.com`,
      password: await HashUtil.hash('CurrentPass1!'),
      accessLevel: 'ADMIN',
      readOnly: false,
      tokenVersion: -1,
    });

    await expect(
      BackofficeUserService.changePassword(String(_id), 'CurrentPass1!', NEW_PASSWORD)
    ).rejects.toThrow('Password change was not applied');
    expect((await raw(BackofficeUser, _id))?.tokenVersion).toBe(-1);
  });
});

describe('login refuses a malformed stored version Mongoose would cast', () => {
  for (const [label, stored] of [
    ['the string "2"', '2'],
    ['the string "abc"', 'abc'],
    ['true', true],
    ['-1', -1],
  ] as Array<[string, unknown]>) {
    it(`issues no token when the stored version is ${label}`, async (ctx) => {
      ctx.skip(!mongoReady, `MongoDB unreachable at ${MONGO_URI}`);
      const appId = await insertLoginableAppUser(CURRENT, stored);
      const officeId = await insertLoginableOfficeUser(CURRENT, stored);

      await expect(appLogin(appId, CURRENT)).rejects.toThrow('Account session version is invalid');
      await expect(officeLogin(officeId, CURRENT)).rejects.toThrow('Account session version is invalid');
      // Refused before the login save: nothing about the account changed.
      expect((await raw(AppUser, appId))?.lastLoginDateTime).toBeUndefined();
    });
  }
});

describe('a login racing a password reset', () => {
  it('app user: the old-password login gets only a pre-reset token, and the reset stands', async (ctx) => {
    ctx.skip(!mongoReady, `MongoDB unreachable at ${MONGO_URI}`);
    const id = await insertLoginableAppUser(CURRENT);
    const pause = pauseAfterPasswordVerified(() => appReset(id));

    const login = await appLogin(id, CURRENT);

    expect(pause.paused).toBe(true);
    expect(login.success).toBe(true);
    const raced = login.data!.token;
    expect(claimOf(raced)).toBe(0);
    await expect(TokenUtil.verifyUserToken(raced)).rejects.toBeInstanceOf(InvalidTokenError);
    const doc = await raw(AppUser, id);
    expect(doc?.tokenVersion).toBe(1);
    expect(await HashUtil.compare(NEW_PASSWORD, doc?.password)).toBe(true); // login save left it alone
    expect(doc?.lastLoginDateTime).toBeInstanceOf(Date); // the login fields were still saved
  });

  it('app user: a stale legacy rehash cannot restore the old password over the reset', async (ctx) => {
    ctx.skip(!mongoReady, `MongoDB unreachable at ${MONGO_URI}`);
    const id = await insertLoginableAppUser(LEGACY);
    const pause = pauseAfterPasswordVerified(() => appReset(id));

    const login = await appLogin(id, LEGACY);

    expect(pause.paused).toBe(true);
    expect(login).toEqual({
      success: false,
      message: 'An incorrect password provided. Please check password and try again.',
    });
    const doc = await raw(AppUser, id);
    expect(doc?.tokenVersion).toBe(1);
    expect(await HashUtil.compare(NEW_PASSWORD, doc?.password)).toBe(true);
    expect(await HashUtil.compare('LegacyPass1!', doc?.password)).toBe(false);
  });

  it('app user: without a race the legacy rehash applies and the version is unchanged', async (ctx) => {
    ctx.skip(!mongoReady, `MongoDB unreachable at ${MONGO_URI}`);
    const id = await insertLoginableAppUser(LEGACY);

    const login = await appLogin(id, LEGACY);

    expect(login.success).toBe(true);
    const doc = await raw(AppUser, id);
    expect(await HashUtil.compare('LegacyPass1!', doc?.password)).toBe(true);
    expect(doc && 'tokenVersion' in doc).toBe(false);
    await expect(TokenUtil.verifyUserToken(login.data!.token)).resolves.toMatchObject({ userId: String(id) });
  });

  it('back office: the old-password login gets only a pre-reset token, and the reset stands', async (ctx) => {
    ctx.skip(!mongoReady, `MongoDB unreachable at ${MONGO_URI}`);
    const id = await insertLoginableOfficeUser(CURRENT);
    const pause = pauseAfterPasswordVerified(() => officeReset(id));

    const { token } = await officeLogin(id, CURRENT);

    expect(pause.paused).toBe(true);
    expect(claimOf(token)).toBe(0);
    await expect(TokenUtil.verifyUserToken(token)).rejects.toBeInstanceOf(InvalidTokenError);
    const doc = await raw(BackofficeUser, id);
    expect(doc?.tokenVersion).toBe(1);
    expect(await HashUtil.compare(NEW_PASSWORD, doc?.password)).toBe(true);
  });

  it('back office: a stale legacy rehash cannot restore the old password over the reset', async (ctx) => {
    ctx.skip(!mongoReady, `MongoDB unreachable at ${MONGO_URI}`);
    const id = await insertLoginableOfficeUser(LEGACY);
    const pause = pauseAfterPasswordVerified(() => officeReset(id));

    await expect(officeLogin(id, LEGACY)).rejects.toThrow('Invalid username or password');

    expect(pause.paused).toBe(true);
    const doc = await raw(BackofficeUser, id);
    expect(doc?.tokenVersion).toBe(1);
    expect(await HashUtil.compare(NEW_PASSWORD, doc?.password)).toBe(true);
    expect(await HashUtil.compare('LegacyPass1!', doc?.password)).toBe(false);
  });

  it('back office: without a race the legacy rehash applies and the version is unchanged', async (ctx) => {
    ctx.skip(!mongoReady, `MongoDB unreachable at ${MONGO_URI}`);
    const id = await insertLoginableOfficeUser(LEGACY);

    const { token } = await officeLogin(id, LEGACY);

    const doc = await raw(BackofficeUser, id);
    expect(await HashUtil.compare('LegacyPass1!', doc?.password)).toBe(true);
    expect(doc && 'tokenVersion' in doc).toBe(false);
    await expect(TokenUtil.verifyUserToken(token)).resolves.toMatchObject({ userId: String(id) });
  });
});

describe('unrelated saves cannot undo an increment', () => {
  it('a stale document saved after a reset keeps the incremented version', async (ctx) => {
    ctx.skip(!mongoReady, `MongoDB unreachable at ${MONGO_URI}`);
    const id = await insertAppUser(NO_VERSION);
    const stale = (await AppUser.findById(id))!; // loaded before the reset

    await appReset(id);
    stale.fcmToken = 'device-token';
    await stale.save({ validateModifiedOnly: true });

    const doc = await raw(AppUser, id);
    expect(doc?.tokenVersion).toBe(1);
    expect(doc?.fcmToken).toBe('device-token');
  });
});
