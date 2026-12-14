// SEC-29: a successful password reset or change revokes every existing session
// token of that account, in both realms, through the real routes.
//
// Tokens are real JWTs: issued by the real login routes, or signed directly to
// stand in for pre-SEC-29 tokens and malformed claims. authenticateJWT and
// TokenUtil run unchanged. Only storage is replaced: in-memory account stores
// return raw stored values (as .lean() does), plus the token blacklist and the
// rate-limit buckets. The in-memory update applies the write guard's intent;
// sec29SessionVersion.integration.test.ts proves the guard against real MongoDB.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import jwt from 'jsonwebtoken';

const activity = vi.hoisted(() => ({ record: vi.fn(async () => undefined) }));
vi.mock('../../src/services/appUserServices/activity.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/appUserServices/activity.service')>()),
  recordAppUserActivity: activity.record,
}));
vi.mock('../../src/services/goalLookup.service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/services/goalLookup.service')>()),
  getLatestGoal: vi.fn(async () => null),
}));

import { createApp } from '../../src/app';
import AppUser from '../../src/models/AppUser';
import BackofficeUser from '../../src/models/BackOfficeUser';
import TokenBlacklist from '../../src/models/TokenBlacklist';
import AuthRateLimitBucket from '../../src/models/AuthRateLimitBucket';
import { GetUserDataService } from '../../src/services/appUserServices/getUserData';
import backofficeUserService from '../../src/services/backofficeuser.service';
import { HashUtil } from '../../src/utils/hash';
import { TokenUtil, TOKEN_VERSION_WRITE_GUARD, parseTokenVersion } from '../../src/utils/token.util';
import { MOBILE_CHANNEL } from '../../src/enums/mobileChannel';

const APP_SECRET = 'sec29-app-secret';
const OFFICE_SECRET = 'sec29-office-secret';
const GENERAL_SECRET = 'sec29-general-secret';
const SECRET_NAMES = ['APP_USER_JWT_SECRET', 'BACKOFFICE_JWT_SECRET', 'GENERAL_TOKEN_SECRET'] as const;

const APP_A = '64b7f0c2a1b2c3d4e5f60a01';
const APP_B = '64b7f0c2a1b2c3d4e5f60a02';
const OFFICE_A = '64b7f0c2a1b2c3d4e5f60b01';
const OFFICE_B = '64b7f0c2a1b2c3d4e5f60b02';

const CURRENT = 'CurrentPass1!';
const NEXT = 'NewPass2!';
const INVALID = { success: false, message: 'Invalid or expired token.' };
const APP_RESET_FAILED = 'Password reset failed. Please request a new reset code.';

type Doc = Record<string, any>;
const appUsers = new Map<string, Doc>();
const officeUsers = new Map<string, Doc>();
const revoked = new Set<string>();
let currentHash = '';

let server: Server;
let base = '';
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const name of SECRET_NAMES) savedEnv[name] = process.env[name];
  process.env.APP_USER_JWT_SECRET = APP_SECRET;
  process.env.BACKOFFICE_JWT_SECRET = OFFICE_SECRET;
  process.env.GENERAL_TOKEN_SECRET = GENERAL_SECRET;
  currentHash = await HashUtil.hash(CURRENT);

  const app = createApp({ ...process.env, FRONTEND_URL: 'https://backoffice.example.com', NODE_ENV: 'production' });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as any).port}/api/v1`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  for (const name of SECRET_NAMES) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
});

// The write guard's intent: absent, or a nonnegative integer below the
// safe-integer limit. Anything else refuses the whole write.
const guardAllows = (stored: unknown) =>
  stored === undefined ||
  (typeof stored === 'number' && Number.isInteger(stored) && stored >= 0 && stored < Number.MAX_SAFE_INTEGER);

function matches(doc: Doc, filter: Doc): boolean {
  if (Array.isArray(filter.$or)) return filter.$or.some((clause: Doc) => matches(doc, clause));
  return Object.entries(filter).every(([key, value]) => doc[key] === value);
}

/** updateOne filter semantics used by the services: the shared guard, $exists, equality. */
function updateFilterMatches(doc: Doc, filter: Doc): boolean {
  return Object.entries(filter).every(([key, condition]) => {
    if (key === '_id') return true; // the document was already looked up by _id
    if (key === '$expr') {
      // The services must send exactly the shared guard.
      expect(condition).toEqual(TOKEN_VERSION_WRITE_GUARD.$expr);
      return guardAllows(doc.tokenVersion);
    }
    if (condition && typeof condition === 'object' && '$exists' in condition) {
      return (key in doc) === condition.$exists;
    }
    return doc[key] === condition;
  });
}

/** findById/findOne/updateOne over an in-memory store, returning raw stored values. */
function installStore(model: any, store: Map<string, Doc>) {
  const query = (find: () => Doc | undefined) => {
    const q: any = {
      select: () => q,
      lean: async () => {
        const doc = find();
        return doc ? { ...doc } : null;
      },
      then: (resolve: any, reject: any) => {
        const doc = find();
        const hydrated = doc ? { ...doc, save: vi.fn(async () => undefined) } : null;
        return Promise.resolve(hydrated).then(resolve, reject);
      },
    };
    return q;
  };

  vi.spyOn(model, 'findById').mockImplementation(((id: unknown) => query(() => store.get(String(id)))) as any);
  vi.spyOn(model, 'findOne').mockImplementation(((filter: Doc) =>
    query(() => [...store.values()].find((doc) => matches(doc, filter)))) as any);
  // Login hydrates its raw snapshot into a real document; its save writes only
  // login fields (never password or version), so it is a no-op here.
  vi.spyOn(model.prototype, 'save').mockImplementation(async function (this: unknown) {
    return this;
  } as any);
  vi.spyOn(model, 'updateOne').mockImplementation((async (filter: Doc, update: Doc) => {
    const doc = store.get(String(filter._id));
    if (!doc || !updateFilterMatches(doc, filter)) return { matchedCount: 0, modifiedCount: 0 };
    Object.assign(doc, update.$set ?? {});
    for (const [key, by] of Object.entries(update.$inc ?? {})) doc[key] = (doc[key] ?? 0) + (by as number);
    return { matchedCount: 1, modifiedCount: 1 };
  }) as any);
}

function seedApp(id: string, extra: Doc = {}) {
  const name = id === APP_A ? 'alice' : 'bob';
  appUsers.set(id, {
    _id: id,
    username: name,
    email: `${name}@example.com`,
    firstName: name,
    lastName: 'User',
    password: currentHash,
    deleted: false,
    dateRegistered: new Date('2026-01-01T00:00:00Z'),
    ...extra,
  });
}

function seedOffice(id: string, extra: Doc = {}) {
  const name = id === OFFICE_A ? 'office-a' : 'office-b';
  officeUsers.set(id, {
    _id: id,
    username: name,
    email: `${name}@example.com`,
    firstName: name,
    lastName: 'Admin',
    password: currentHash,
    accessLevel: 'ADMIN',
    readOnly: false,
    ...extra,
  });
}

beforeEach(() => {
  appUsers.clear();
  officeUsers.clear();
  revoked.clear();
  activity.record.mockClear();
  installStore(AppUser, appUsers);
  installStore(BackofficeUser, officeUsers);
  vi.spyOn(TokenBlacklist, 'findOne').mockImplementation((async (filter: Doc) =>
    revoked.has(filter.token) ? { token: filter.token } : null) as any);
  vi.spyOn(TokenBlacklist, 'updateOne').mockImplementation((async (filter: Doc) => {
    revoked.add(filter.token);
    return { acknowledged: true };
  }) as any);
  vi.spyOn(AuthRateLimitBucket, 'findOneAndUpdate').mockImplementation((() => ({
    lean: async () => ({ count: 1 }),
  })) as any);
  vi.spyOn(GetUserDataService, 'getOwnProfile').mockImplementation((async (id: string) => ({ id })) as any);
  vi.spyOn(backofficeUserService, 'getAll').mockResolvedValue([] as any);

  seedApp(APP_A);
  seedApp(APP_B);
  seedOffice(OFFICE_A);
  seedOffice(OFFICE_B);
});

afterEach(() => vi.restoreAllMocks());

async function send(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    // HTML responses (unsubscribe confirmation page) stay as text.
  }
  return { status: res.status, body, text };
}

async function appLogin(username: string, password = CURRENT) {
  const res = await send('POST', '/auth/login', {
    body: { emailOrUsername: username, password, mobileChannel: MOBILE_CHANNEL.WEB },
  });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

async function officeLogin(username: string, password = CURRENT) {
  const res = await send('POST', '/backoffice-users/login', { body: { username, password } });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

const appSession = (token: string) => send('GET', '/users/me', { token });
const officeSession = (token: string) => send('GET', '/backoffice-users', { token });

/** A token shaped like those issued before SEC-29: no tokenVersion claim. */
const legacyAppToken = (id: string, claims: Doc = {}) =>
  jwt.sign({ userId: id, role: 'APP_USER', username: 'alice', email: 'alice@example.com', ...claims }, APP_SECRET, {
    expiresIn: '2h',
  });
const legacyOfficeToken = (id: string, claims: Doc = {}) =>
  jwt.sign({ userId: id, role: 'BACKOFFICE_USER', username: 'office-a', accessLevel: 'ADMIN', ...claims }, OFFICE_SECRET, {
    expiresIn: '2h',
  });

const claimOf = (token: string) => (jwt.decode(token) as Doc).tokenVersion;

// Two logins within the same second sign identical JWTs. A second session of
// the same account gets a distinct issue time so it is a different token.
const earlier = () => ({ tokenVersion: 0, iat: Math.floor(Date.now() / 1000) - 30 });

describe('login issues the current session version', () => {
  it('puts the stored version into app-user and back-office tokens', async () => {
    appUsers.get(APP_A)!.tokenVersion = 3;
    officeUsers.get(OFFICE_A)!.tokenVersion = 7;

    const appToken = await appLogin('alice');
    const officeToken = await officeLogin('office-a');

    expect(claimOf(appToken)).toBe(3);
    expect(claimOf(officeToken)).toBe(7);
    expect((await appSession(appToken)).status).toBe(200);
    expect((await officeSession(officeToken)).status).toBe(200);
  });

  it('issues version 0 for an account that has never stored one', async () => {
    expect('tokenVersion' in appUsers.get(APP_A)!).toBe(false);

    const appToken = await appLogin('alice');
    const officeToken = await officeLogin('office-a');

    expect(claimOf(appToken)).toBe(0);
    expect(claimOf(officeToken)).toBe(0);
    expect((await appSession(appToken)).status).toBe(200);
    expect((await officeSession(officeToken)).status).toBe(200);
  });
});

describe('pre-SEC-29 compatibility', () => {
  it('keeps a token without a version claim valid for an account without a stored version', async () => {
    expect((await appSession(legacyAppToken(APP_A))).status).toBe(200);
    expect((await officeSession(legacyOfficeToken(OFFICE_A))).status).toBe(200);
  });

  it('treats a missing claim as 0, so it fails once the account has moved past 0', async () => {
    appUsers.get(APP_A)!.tokenVersion = 1;
    officeUsers.get(OFFICE_A)!.tokenVersion = 1;

    expect(await appSession(legacyAppToken(APP_A))).toMatchObject({ status: 401, body: INVALID });
    expect(await officeSession(legacyOfficeToken(OFFICE_A))).toMatchObject({ status: 401, body: INVALID });
  });

  it('accepts an explicit version-0 claim for an account without a stored version', async () => {
    expect((await appSession(legacyAppToken(APP_A, { tokenVersion: 0 }))).status).toBe(200);
  });
});

describe('app-user password reset', () => {
  it('revokes existing sessions, leaves other accounts alone and stays single-use', async () => {
    const loggedIn = await appLogin('alice');
    const legacy = legacyAppToken(APP_A);
    const otherAccount = await appLogin('bob');
    const resetToken = TokenUtil.generateToken(APP_A, 'password_reset');

    const reset = await send('POST', '/auth/reset-password', { body: { token: resetToken, newPassword: NEXT } });

    expect(reset.status).toBe(200);
    expect(reset.body).toEqual({ success: true, message: 'Password reset successfully' });
    expect(appUsers.get(APP_A)!.tokenVersion).toBe(1);
    expect(await HashUtil.compare(NEXT, appUsers.get(APP_A)!.password)).toBe(true);

    expect(await appSession(loggedIn)).toMatchObject({ status: 401, body: INVALID });
    expect(await appSession(legacy)).toMatchObject({ status: 401, body: INVALID });
    expect((await appSession(otherAccount)).status).toBe(200);
    expect('tokenVersion' in appUsers.get(APP_B)!).toBe(false);

    const fresh = await appLogin('alice', NEXT);
    expect(claimOf(fresh)).toBe(1);
    expect((await appSession(fresh)).status).toBe(200);

    const reuse = await send('POST', '/auth/reset-password', { body: { token: resetToken, newPassword: 'Another3!' } });
    expect(reuse.status).toBe(400);
    expect(reuse.body.message).toBe('This token has already been used or is invalid');
    expect(appUsers.get(APP_A)!.tokenVersion).toBe(1);
    expect((await appSession(fresh)).status).toBe(200);
  });

  it('writes nothing and keeps sessions for a weak new password', async () => {
    const loggedIn = await appLogin('alice');
    const resetToken = TokenUtil.generateToken(APP_A, 'password_reset');

    const reset = await send('POST', '/auth/reset-password', { body: { token: resetToken, newPassword: 'short' } });

    expect(reset.status).toBe(400);
    expect(AppUser.updateOne).not.toHaveBeenCalled();
    expect('tokenVersion' in appUsers.get(APP_A)!).toBe(false);
    expect((await appSession(loggedIn)).status).toBe(200);
  });
});

describe('app-user change-password', () => {
  it('revokes every session of the account, including the caller, and nothing else', async () => {
    const caller = await appLogin('alice');
    const secondDevice = legacyAppToken(APP_A, earlier());
    const otherAccount = await appLogin('bob');
    expect(secondDevice).not.toBe(caller);
    expect((await appSession(secondDevice)).status).toBe(200);

    const change = await send('PUT', '/auth/change-password', {
      token: caller,
      body: { formerPassword: CURRENT, newPassword: NEXT },
    });

    expect(change.status).toBe(200);
    expect(change.body).toEqual({ success: true, message: 'Password change Successful' });
    expect(appUsers.get(APP_A)!.tokenVersion).toBe(1);
    expect(await appSession(caller)).toMatchObject({ status: 401, body: INVALID });
    expect(await appSession(secondDevice)).toMatchObject({ status: 401, body: INVALID });
    expect((await appSession(otherAccount)).status).toBe(200);

    const fresh = await appLogin('alice', NEXT);
    expect((await appSession(fresh)).status).toBe(200);
  });

  it('does not increment the version when the current password is wrong', async () => {
    const caller = await appLogin('alice');

    const change = await send('PUT', '/auth/change-password', {
      token: caller,
      body: { formerPassword: 'WrongPass9!', newPassword: NEXT },
    });

    expect(change.status).toBe(401);
    expect('tokenVersion' in appUsers.get(APP_A)!).toBe(false);
    expect((await appSession(caller)).status).toBe(200);
  });
});

describe('back-office password reset', () => {
  it('revokes existing sessions, leaves other accounts alone and stays single-use', async () => {
    const loggedIn = await officeLogin('office-a');
    const legacy = legacyOfficeToken(OFFICE_A);
    const otherAccount = await officeLogin('office-b');
    const resetToken = TokenUtil.generateToken(OFFICE_A, 'password_reset', undefined, 'BACKOFFICE_USER');

    const reset = await send('POST', '/backoffice-users/reset-password', {
      body: { token: resetToken, newPassword: NEXT },
    });

    expect(reset.status).toBe(200);
    expect(reset.body).toEqual({
      success: true,
      message: 'Password reset successful.',
      data: { success: true, message: 'Password reset successfully' },
    });
    expect(officeUsers.get(OFFICE_A)!.tokenVersion).toBe(1);
    expect(await HashUtil.compare(NEXT, officeUsers.get(OFFICE_A)!.password)).toBe(true);

    expect(await officeSession(loggedIn)).toMatchObject({ status: 401, body: INVALID });
    expect(await officeSession(legacy)).toMatchObject({ status: 401, body: INVALID });
    expect((await officeSession(otherAccount)).status).toBe(200);

    const fresh = await officeLogin('office-a', NEXT);
    expect(claimOf(fresh)).toBe(1);
    expect((await officeSession(fresh)).status).toBe(200);

    const reuse = await send('POST', '/backoffice-users/reset-password', {
      body: { token: resetToken, newPassword: 'Another3!' },
    });
    expect(reuse).toMatchObject({ status: 400, body: { success: false, message: 'Invalid or expired password reset token.' } });
    expect(officeUsers.get(OFFICE_A)!.tokenVersion).toBe(1);
  });
});

describe('back-office change-password', () => {
  it('revokes every session of the account, including the caller, and nothing else', async () => {
    const caller = await officeLogin('office-a');
    const secondDevice = legacyOfficeToken(OFFICE_A, earlier());
    const otherAccount = await officeLogin('office-b');
    expect(secondDevice).not.toBe(caller);
    expect((await officeSession(secondDevice)).status).toBe(200);

    const change = await send('POST', '/backoffice-users/change-password', {
      token: caller,
      body: { currentPassword: CURRENT, newPassword: NEXT },
    });

    expect(change.status).toBe(200);
    expect(change.body).toEqual({ success: true, message: 'Password changed successfully.' });
    expect(officeUsers.get(OFFICE_A)!.tokenVersion).toBe(1);
    expect(await officeSession(caller)).toMatchObject({ status: 401, body: INVALID });
    expect(await officeSession(secondDevice)).toMatchObject({ status: 401, body: INVALID });
    expect((await officeSession(otherAccount)).status).toBe(200);

    const fresh = await officeLogin('office-a', NEXT);
    expect((await officeSession(fresh)).status).toBe(200);
  });

  it('writes nothing for a weak new password or a wrong current password', async () => {
    const caller = await officeLogin('office-a');

    const weak = await send('POST', '/backoffice-users/change-password', {
      token: caller,
      body: { currentPassword: CURRENT, newPassword: 'short' },
    });
    const wrong = await send('POST', '/backoffice-users/change-password', {
      token: caller,
      body: { currentPassword: 'WrongPass9!', newPassword: NEXT },
    });

    expect(weak.status).toBe(400);
    expect(wrong.status).toBe(401);
    expect(BackofficeUser.updateOne).not.toHaveBeenCalled();
    expect((await officeSession(caller)).status).toBe(200);
  });
});

describe('malformed stored versions fail closed', () => {
  const MALFORMED: Array<[string, unknown]> = [
    ['-1', -1],
    ['1.5', 1.5],
    ['the string "0"', '0'],
    ['true', true],
    ['null', null],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['an object', { $numberInt: '0' }],
  ];

  for (const [label, stored] of MALFORMED) {
    it(`rejects sessions and refuses login when the stored version is ${label}`, async () => {
      appUsers.get(APP_A)!.tokenVersion = stored;
      officeUsers.get(OFFICE_A)!.tokenVersion = stored;

      expect(await appSession(legacyAppToken(APP_A))).toMatchObject({ status: 401, body: INVALID });
      expect(await appSession(legacyAppToken(APP_A, { tokenVersion: 0 }))).toMatchObject({ status: 401, body: INVALID });
      expect(await officeSession(legacyOfficeToken(OFFICE_A))).toMatchObject({ status: 401, body: INVALID });

      const appLoginRes = await send('POST', '/auth/login', {
        body: { emailOrUsername: 'alice', password: CURRENT, mobileChannel: MOBILE_CHANNEL.WEB },
      });
      expect(appLoginRes).toMatchObject({
        status: 500,
        body: { success: false, message: 'Internal server error during authentication' },
      });
      const officeLoginRes = await send('POST', '/backoffice-users/login', {
        body: { username: 'office-a', password: CURRENT },
      });
      expect(officeLoginRes).toMatchObject({
        status: 401,
        body: { success: false, message: 'Invalid username or password.' },
      });
      expect(appLoginRes.text).not.toMatch(/eyJ/);
      expect(officeLoginRes.text).not.toMatch(/eyJ/);
    });
  }

  it('refuses an app-user reset over a stored -1 without reviving version-0 sessions', async () => {
    appUsers.get(APP_A)!.tokenVersion = -1;
    const passwordBefore = appUsers.get(APP_A)!.password;
    const legacy = legacyAppToken(APP_A);
    const resetToken = TokenUtil.generateToken(APP_A, 'password_reset');

    const reset = await send('POST', '/auth/reset-password', { body: { token: resetToken, newPassword: NEXT } });

    expect(reset).toMatchObject({ status: 400, body: { success: false, message: APP_RESET_FAILED } });
    expect(reset.text).not.toContain(APP_A);
    expect(reset.text).not.toMatch(/tokenVersion/i);
    // Neither field changed: no $inc from -1 to 0, and the old password stands.
    expect(appUsers.get(APP_A)!.tokenVersion).toBe(-1);
    expect(appUsers.get(APP_A)!.password).toBe(passwordBefore);
    expect(await appSession(legacy)).toMatchObject({ status: 401, body: INVALID });
    expect(revoked.has(resetToken)).toBe(false);
  });

  it('refuses a back-office reset over a stored -1 without reviving version-0 sessions', async () => {
    officeUsers.get(OFFICE_A)!.tokenVersion = -1;
    const passwordBefore = officeUsers.get(OFFICE_A)!.password;
    const resetToken = TokenUtil.generateToken(OFFICE_A, 'password_reset', undefined, 'BACKOFFICE_USER');

    const reset = await send('POST', '/backoffice-users/reset-password', {
      body: { token: resetToken, newPassword: NEXT },
    });

    expect(reset).toMatchObject({ status: 400, body: { success: false, message: 'Invalid or expired password reset token.' } });
    expect(officeUsers.get(OFFICE_A)!.tokenVersion).toBe(-1);
    expect(officeUsers.get(OFFICE_A)!.password).toBe(passwordBefore);
    expect(await officeSession(legacyOfficeToken(OFFICE_A))).toMatchObject({ status: 401, body: INVALID });
  });

  it('cannot reach change-password at all over a stored -1', async () => {
    appUsers.get(APP_A)!.tokenVersion = -1;
    officeUsers.get(OFFICE_A)!.tokenVersion = -1;

    const app = await send('PUT', '/auth/change-password', {
      token: legacyAppToken(APP_A),
      body: { formerPassword: CURRENT, newPassword: NEXT },
    });
    const office = await send('POST', '/backoffice-users/change-password', {
      token: legacyOfficeToken(OFFICE_A),
      body: { currentPassword: CURRENT, newPassword: NEXT },
    });

    expect(app).toMatchObject({ status: 401, body: INVALID });
    expect(office).toMatchObject({ status: 401, body: INVALID });
    expect(AppUser.updateOne).not.toHaveBeenCalled();
    expect(BackofficeUser.updateOne).not.toHaveBeenCalled();
  });

  it('returns only the generic message when the app-user reset write fails', async () => {
    vi.mocked(AppUser.updateOne).mockRejectedValueOnce(
      new Error(`Cannot apply $inc to a value of non-numeric type. {_id: ObjectId('${APP_A}')} has the field 'tokenVersion'`)
    );
    const resetToken = TokenUtil.generateToken(APP_A, 'password_reset');

    const reset = await send('POST', '/auth/reset-password', { body: { token: resetToken, newPassword: NEXT } });

    expect(reset).toMatchObject({ status: 400, body: { success: false, message: APP_RESET_FAILED } });
    expect(reset.text).not.toContain(APP_A);
    expect(reset.text).not.toMatch(/\$inc|tokenVersion|ObjectId/);
  });
});

describe('malformed version claims are rejected before any account lookup', () => {
  for (const [label, claim] of [
    ['-1', -1],
    ['1.5', 1.5],
    ['the string "0"', '0'],
    ['null', null],
    ['true', true],
  ] as Array<[string, unknown]>) {
    it(`rejects a token whose tokenVersion claim is ${label}`, async () => {
      const res = await appSession(legacyAppToken(APP_A, { tokenVersion: claim }));

      expect(res).toMatchObject({ status: 401, body: INVALID });
      expect(AppUser.findById).not.toHaveBeenCalled();
    });
  }
});

describe('purpose-scoped tokens are not session tokens', () => {
  it('keeps unsubscribe and account-deletion links working after a reset', async () => {
    const unsubscribe = TokenUtil.generateUnsubscribeToken(APP_A, 'alice@example.com');
    const deletion = TokenUtil.generateToken(APP_A, 'account_deletion');
    const resetToken = TokenUtil.generateToken(APP_A, 'password_reset');
    expect((await send('POST', '/auth/reset-password', { body: { token: resetToken, newPassword: NEXT } })).status).toBe(200);
    expect(appUsers.get(APP_A)!.tokenVersion).toBe(1);

    const unsub = await send('POST', `/users/unsubscribe/${unsubscribe}`);
    expect(unsub.status).toBe(200);
    expect(appUsers.get(APP_A)!.allowReminderEmails).toBe(false);

    const check = await send('GET', `/users/me/deletion-requests/${deletion}`);
    expect(check.status).toBe(200);
    expect(check.body.data).toEqual({ valid: true, pending: true });
  });

  it('never accepts a purpose-scoped token as a session', async () => {
    const unsubscribe = TokenUtil.generateUnsubscribeToken(APP_A, 'alice@example.com');
    const resetToken = TokenUtil.generateToken(APP_A, 'password_reset');

    expect(await appSession(unsubscribe)).toMatchObject({ status: 401, body: INVALID });
    expect(await appSession(resetToken)).toMatchObject({ status: 401, body: INVALID });
  });
});

describe('logout, blacklist, expiry and activity are unchanged', () => {
  it('logout revokes only the presented app-user token and leaves the version alone', async () => {
    const first = await appLogin('alice');
    const second = legacyAppToken(APP_A, earlier());

    expect((await send('POST', '/auth/logout', { token: first })).status).toBe(200);

    expect(await appSession(first)).toMatchObject({
      status: 401,
      body: { success: false, message: 'Token expired or revoked. Please log in again.' },
    });
    expect((await appSession(second)).status).toBe(200);
    expect('tokenVersion' in appUsers.get(APP_A)!).toBe(false);
  });

  it('logout revokes only the presented back-office token', async () => {
    const first = await officeLogin('office-a');
    const second = legacyOfficeToken(OFFICE_A, earlier());

    expect((await send('POST', '/backoffice-users/logout', { token: first })).status).toBe(200);

    expect((await officeSession(first)).status).toBe(401);
    expect((await officeSession(second)).status).toBe(200);
  });

  it('still rejects an expired token whose version matches', async () => {
    const now = Math.floor(Date.now() / 1000);
    const expired = jwt.sign(
      { userId: APP_A, role: 'APP_USER', tokenVersion: 0, iat: now - 7200, exp: now - 60 },
      APP_SECRET
    );

    expect(await appSession(expired)).toMatchObject({ status: 401, body: INVALID });
  });

  it('records activity only for a current session, never for a revoked one', async () => {
    const before = await appLogin('alice');
    expect((await appSession(before)).status).toBe(200);
    expect(activity.record).toHaveBeenCalledWith(APP_A);

    appUsers.get(APP_A)!.tokenVersion = 1; // as after a reset or change
    activity.record.mockClear();

    expect((await appSession(before)).status).toBe(401);
    expect(activity.record).not.toHaveBeenCalled();
  });
});

describe('a login racing a password reset', () => {
  // A hash created before whitespace normalization: logging in with this exact
  // value verifies through the legacy branch and asks for a rehash.
  const LEGACY = 'Legacy Pass1!';
  let legacyHash = '';
  beforeAll(async () => {
    legacyHash = await HashUtil.hash(LEGACY);
  });

  /**
   * Deterministic interleaving: the first successful password comparison (the
   * login has now verified the old password against its account snapshot)
   * runs `duringPause` to completion before the login continues.
   */
  function pauseAfterPasswordVerified(duringPause: () => Promise<void>) {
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

  const resetApp = async () => {
    const res = await send('POST', '/auth/reset-password', {
      body: { token: TokenUtil.generateToken(APP_A, 'password_reset'), newPassword: NEXT },
    });
    expect(res.status).toBe(200);
  };
  const resetOffice = async () => {
    const res = await send('POST', '/backoffice-users/reset-password', {
      body: { token: TokenUtil.generateToken(OFFICE_A, 'password_reset', undefined, 'BACKOFFICE_USER'), newPassword: NEXT },
    });
    expect(res.status).toBe(200);
  };
  const appLoginRequest = (password: string) =>
    send('POST', '/auth/login', { body: { emailOrUsername: 'alice', password, mobileChannel: MOBILE_CHANNEL.WEB } });

  it('app user: the old-password login only gets a token for the pre-reset version', async () => {
    const pause = pauseAfterPasswordVerified(resetApp);

    const login = await appLoginRequest(CURRENT);

    expect(pause.paused).toBe(true);
    expect(appUsers.get(APP_A)!.tokenVersion).toBe(1); // the reset landed mid-login
    expect(login.status).toBe(200); // response contract unchanged
    const raced = login.body.data.token as string;
    expect(claimOf(raced)).toBe(0); // version captured with the verified hash
    expect(await appSession(raced)).toMatchObject({ status: 401, body: INVALID });
    expect(await HashUtil.compare(NEXT, appUsers.get(APP_A)!.password)).toBe(true);

    expect((await appLoginRequest(CURRENT)).status).toBe(400);
    const fresh = await appLogin('alice', NEXT);
    expect(claimOf(fresh)).toBe(1);
    expect((await appSession(fresh)).status).toBe(200);
  });

  it('app user: a stale legacy rehash cannot restore the old password over the reset', async () => {
    appUsers.get(APP_A)!.password = legacyHash;
    const pause = pauseAfterPasswordVerified(resetApp);

    const login = await appLoginRequest(LEGACY);

    expect(pause.paused).toBe(true);
    expect(login).toMatchObject({
      status: 400,
      body: { success: false, message: 'An incorrect password provided. Please check password and try again.' },
    });
    expect(login.text).not.toMatch(/eyJ/);
    const stored = appUsers.get(APP_A)!;
    expect(stored.tokenVersion).toBe(1);
    expect(await HashUtil.compare(NEXT, stored.password)).toBe(true);
    expect(await HashUtil.compare('LegacyPass1!', stored.password)).toBe(false);
  });

  it('app user: without a race the legacy rehash still applies and keeps the session valid', async () => {
    appUsers.get(APP_A)!.password = legacyHash;

    const login = await appLoginRequest(LEGACY);

    expect(login.status).toBe(200);
    expect(await HashUtil.compare('LegacyPass1!', appUsers.get(APP_A)!.password)).toBe(true);
    expect('tokenVersion' in appUsers.get(APP_A)!).toBe(false);
    expect((await appSession(login.body.data.token)).status).toBe(200);
  });

  it('back office: the old-password login only gets a token for the pre-reset version', async () => {
    const pause = pauseAfterPasswordVerified(resetOffice);

    const login = await send('POST', '/backoffice-users/login', { body: { username: 'office-a', password: CURRENT } });

    expect(pause.paused).toBe(true);
    expect(officeUsers.get(OFFICE_A)!.tokenVersion).toBe(1);
    expect(login.status).toBe(200);
    const raced = login.body.data.token as string;
    expect(claimOf(raced)).toBe(0);
    expect(await officeSession(raced)).toMatchObject({ status: 401, body: INVALID });
    expect(await HashUtil.compare(NEXT, officeUsers.get(OFFICE_A)!.password)).toBe(true);

    const fresh = await officeLogin('office-a', NEXT);
    expect(claimOf(fresh)).toBe(1);
    expect((await officeSession(fresh)).status).toBe(200);
  });

  // The back-office login route normalizes the password before the service, so
  // the legacy branch is reachable only at the service; call it directly.
  it('back office: a stale legacy rehash cannot restore the old password over the reset', async () => {
    officeUsers.get(OFFICE_A)!.password = legacyHash;
    const pause = pauseAfterPasswordVerified(resetOffice);

    await expect(backofficeUserService.loginService('office-a', LEGACY)).rejects.toThrow(
      'Invalid username or password'
    );

    expect(pause.paused).toBe(true);
    const stored = officeUsers.get(OFFICE_A)!;
    expect(stored.tokenVersion).toBe(1);
    expect(await HashUtil.compare(NEXT, stored.password)).toBe(true);
    expect(await HashUtil.compare('LegacyPass1!', stored.password)).toBe(false);
  });

  it('back office: without a race the legacy rehash still applies and keeps the session valid', async () => {
    officeUsers.get(OFFICE_A)!.password = legacyHash;

    const { token } = await backofficeUserService.loginService('office-a', LEGACY);

    expect(await HashUtil.compare('LegacyPass1!', officeUsers.get(OFFICE_A)!.password)).toBe(true);
    expect('tokenVersion' in officeUsers.get(OFFICE_A)!).toBe(false);
    expect((await officeSession(token)).status).toBe(200);
  });
});

describe('parseTokenVersion', () => {
  it('counts only an absent value as 0 and accepts only nonnegative safe integers', () => {
    expect(parseTokenVersion(undefined)).toBe(0);
    expect(parseTokenVersion(0)).toBe(0);
    expect(parseTokenVersion(5)).toBe(5);
    expect(parseTokenVersion(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
    for (const bad of [null, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '1', true, {}, []]) {
      expect(parseTokenVersion(bad)).toBeNull();
    }
  });
});
