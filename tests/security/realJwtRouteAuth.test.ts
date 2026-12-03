// B16 SEC-01 / SEC-08: real JWT verification through the mounted middleware.
//
// sec01Sec08Ownership.test.ts replaces token verification to focus on
// ownership. Here TokenUtil runs for real: tokens are signed with jsonwebtoken
// and verified by authenticateJWT on the actual /api/v1/users/me routes. Only
// the account lookup, the blacklist lookup and the services are stubbed, so no
// database is needed.
//
// Issuer/audience/algorithm configuration is SEC-21 and deliberately not
// asserted here; these tests cover the behaviour that exists today.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import jwt from 'jsonwebtoken';
import { createApp } from '../../src/app';
import AppUser from '../../src/models/AppUser';
import BackofficeUser from '../../src/models/BackOfficeUser';
import TokenBlacklist from '../../src/models/TokenBlacklist';
import { GetUserDataService } from '../../src/services/appUserServices/getUserData';
import { AppUserService } from '../../src/services/appUserServices/appUserService.service';

const APP_SECRET = 'route-test-app-secret';
const OFFICE_SECRET = 'route-test-office-secret';
const OWNER = '64b7f0c2a1b2c3d4e5f60718';
const VICTIM = '64b7f0c2a1b2c3d4e5f60799';
const INVALID = { success: false, message: 'Invalid or expired token.' };

const SECRET_NAMES = ['APP_USER_JWT_SECRET', 'BACKOFFICE_JWT_SECRET', 'GENERAL_TOKEN_SECRET'] as const;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const name of SECRET_NAMES) savedEnv[name] = process.env[name];
  process.env.APP_USER_JWT_SECRET = APP_SECRET;
  process.env.BACKOFFICE_JWT_SECRET = OFFICE_SECRET;
  process.env.GENERAL_TOKEN_SECRET = 'route-test-general-secret';
});

afterAll(() => {
  for (const name of SECRET_NAMES) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
});

/** Stubs Model.findById(id).select(...).lean() with a stored document, null, or a failure. */
function storedAccount(model: any, result: Record<string, unknown> | null | Error) {
  return vi.spyOn(model, 'findById').mockReturnValue({
    select: () => ({ lean: () => (result instanceof Error ? Promise.reject(result) : Promise.resolve(result)) }),
  } as any);
}

const appToken = (claims: Record<string, unknown> = {}, secret = APP_SECRET, options: jwt.SignOptions = { expiresIn: '2h' }) =>
  jwt.sign({ userId: OWNER, role: 'APP_USER', username: 'owner', email: 'owner@example.com', ...claims }, secret, options);

function base64url(value: object) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

async function send(method: string, path: string, token?: string, body?: unknown) {
  const app = createApp({ ...process.env, FRONTEND_URL: 'https://backoffice.example.com', NODE_ENV: 'production' });
  const server: Server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as any).port}/api/v1${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
}

let ownProfile: ReturnType<typeof vi.spyOn>;
let appUserLookup: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.spyOn(TokenBlacklist, 'findOne').mockResolvedValue(null as any);
  appUserLookup = storedAccount(AppUser, { _id: OWNER, username: 'owner', email: 'owner@example.com', deleted: false });
  ownProfile = vi.spyOn(GetUserDataService, 'getOwnProfile').mockResolvedValue({ id: OWNER } as any);
});

afterEach(() => vi.restoreAllMocks());

describe('a valid app-user token', () => {
  it('authenticates and reads the profile of the verified subject', async () => {
    const res = await send('GET', '/users/me', appToken());

    expect(res.status).toBe(200);
    expect(ownProfile).toHaveBeenCalledWith(OWNER);
    expect(appUserLookup).toHaveBeenCalledWith(OWNER);
  });

  it('updates the verified subject, not an id supplied in the body', async () => {
    const update = vi.spyOn(AppUserService, 'updateUser').mockResolvedValue({ id: OWNER } as any);

    const res = await send('PUT', '/users/me', appToken(), { Id: VICTIM, id: VICTIM, _id: VICTIM, firstName: 'Updated' });

    expect(res.status).toBe(200);
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0]).toBe(OWNER);
  });
});

describe('tokens that fail verification are rejected with 401 before any account lookup', () => {
  const now = Math.floor(Date.now() / 1000);
  const cases: Array<[string, () => string]> = [
    ['expired', () => appToken({ iat: now - 7200, exp: now - 60 }, APP_SECRET, {})],
    ['signed with the wrong secret', () => appToken({}, 'not-the-app-secret')],
    ['unsigned (alg "none")', () => `${base64url({ alg: 'none', typ: 'JWT' })}.${base64url({ userId: OWNER, role: 'APP_USER' })}.`],
    ['an app-user role signed with the back-office secret', () => appToken({}, OFFICE_SECRET)],
    ['a back-office role claim signed with the app-user secret', () => appToken({ role: 'BACKOFFICE_USER' })],
    ['an unknown role claim', () => appToken({ role: 'ADMIN' })],
    ['missing the user id', () => jwt.sign({ role: 'APP_USER' }, APP_SECRET, { expiresIn: '2h' })],
    ['malformed', () => 'not-a-jwt'],
  ];

  for (const [label, token] of cases) {
    it(`rejects a token that is ${label}`, async () => {
      const res = await send('GET', '/users/me', token());

      expect(res.status).toBe(401);
      expect(res.body).toEqual(INVALID);
      expect(appUserLookup).not.toHaveBeenCalled();
      expect(ownProfile).not.toHaveBeenCalled();
    });
  }
});

describe('verified tokens whose account cannot be used', () => {
  it('rejects a token for a deleted account', async () => {
    appUserLookup.mockRestore();
    storedAccount(AppUser, { _id: OWNER, username: 'owner', email: 'owner@example.com', deleted: true });

    const res = await send('GET', '/users/me', appToken());

    expect(res.status).toBe(401);
    expect(res.body).toEqual(INVALID);
    expect(ownProfile).not.toHaveBeenCalled();
  });

  it('rejects a token whose account no longer exists', async () => {
    appUserLookup.mockRestore();
    storedAccount(AppUser, null);

    const res = await send('GET', '/users/me', appToken());

    expect(res.status).toBe(401);
    expect(res.body).toEqual(INVALID);
    expect(ownProfile).not.toHaveBeenCalled();
  });

  it('rejects a revoked token', async () => {
    vi.mocked(TokenBlacklist.findOne).mockResolvedValue({ token: 'revoked' } as any);

    const res = await send('GET', '/users/me', appToken());

    expect(res.status).toBe(401);
    expect(res.body).toEqual({ success: false, message: 'Token expired or revoked. Please log in again.' });
    expect(ownProfile).not.toHaveBeenCalled();
  });

  it('reports a failed account lookup as 503, not as a dead session', async () => {
    appUserLookup.mockRestore();
    storedAccount(AppUser, new Error('database unavailable'));

    const res = await send('GET', '/users/me', appToken());

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ success: false, message: 'Authentication temporarily unavailable' });
    expect(ownProfile).not.toHaveBeenCalled();
  });
});

describe('a valid back-office token', () => {
  it('authenticates but is refused on an app-user route', async () => {
    const officeLookup = storedAccount(BackofficeUser, {
      _id: 'office-id',
      username: 'office',
      email: 'office@example.com',
      accessLevel: 'ADMIN',
      readOnly: false,
    });
    const token = jwt.sign({ userId: 'office-id', role: 'BACKOFFICE_USER', accessLevel: 'ADMIN' }, OFFICE_SECRET, {
      expiresIn: '2h',
    });

    const res = await send('GET', '/users/me', token);

    expect(res.status).toBe(403);
    expect(res.body).toEqual({ success: false, message: 'Access denied. Only APP_USERs are allowed.' });
    expect(officeLookup).toHaveBeenCalledWith('office-id');
    expect(appUserLookup).not.toHaveBeenCalled();
    expect(ownProfile).not.toHaveBeenCalled();
  });
});
