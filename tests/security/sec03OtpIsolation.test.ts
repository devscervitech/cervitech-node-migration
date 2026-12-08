// B16 SEC-03: password-reset OTP isolation, OTP_DEBUG and per-address limits.
//
// - Reset codes are bound to a realm (APP_USER / BACKOFFICE_USER), a realm
//   purpose and one account, so a code can never be used across realms or
//   accounts, and issuing in one realm never touches another.
// - Codes are never returned or logged, whatever OTP_DEBUG says.
// - Public reset requests are limited per email address (10 per hour, shared
//   by both realms, counted whether or not an account exists), on top of the
//   unchanged per-IP limits.
//
// OtpService runs for real against an in-memory OtpCode stand-in; the reset
// routes run through the real app. No database or email provider is contacted.
import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../../src/app';
import OtpCode, { OTP_RESET_PURPOSE } from '../../src/models/OtpCode';
import AppUser from '../../src/models/AppUser';
import BackofficeUser from '../../src/models/BackOfficeUser';
import AuthRateLimitBucket from '../../src/models/AuthRateLimitBucket';
import { OtpService } from '../../src/services/otp.service';
import { AuthService } from '../../src/services/auth.service';
import BackofficeUserService from '../../src/services/backofficeuser.service';
import { EmailUtils } from '../../src/utils/EmailService/emailutils';
import { HashUtil } from '../../src/utils/hash';
import { logger } from '../../src/utils/logger';
import { swaggerSpec } from '../../src/config/swagger';
import { RESET_REQUEST_ADDRESS_LIMIT, authRateLimit } from '../../src/middlewares/authRateLimit.middleware';

const SHARED_EMAIL = 'shared@example.com';
const APP = { realm: 'APP_USER' as const, accountId: 'app-account-1', email: SHARED_EMAIL };
const OFFICE = { realm: 'BACKOFFICE_USER' as const, accountId: 'office-account-1', email: SHARED_EMAIL };
const GENERIC = OtpService.genericMessage();

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// ---------------------------------------------------------------------------
// In-memory OtpCode store (exact-match semantics, like MongoDB equality filters)
// ---------------------------------------------------------------------------
type StoredCode = Record<string, any>;
let codes: StoredCode[] = [];
let nextId = 1;

function matches(doc: StoredCode, filter: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([key, value]) => {
    // A filter with an undefined field would be dropped by a real query and
    // match too much; the service must never build one.
    if (value === undefined) throw new Error(`filter field "${key}" is undefined`);
    if (value && typeof value === 'object' && '$gt' in (value as object)) {
      return doc[key] instanceof Date && doc[key] > (value as { $gt: Date }).$gt;
    }
    return doc[key] === value;
  });
}

function useCodeStore() {
  codes = [];
  const newest = (filter: Record<string, unknown>) =>
    codes.filter((doc) => matches(doc, filter)).sort((a, b) => b.createdAt - a.createdAt)[0] ?? null;

  vi.spyOn(OtpCode, 'findOne').mockImplementation(((filter: Record<string, unknown>) => ({
    sort: async () => newest(filter),
    then: (resolve: any, reject: any) => Promise.resolve(newest(filter)).then(resolve, reject),
  })) as any);
  vi.spyOn(OtpCode, 'countDocuments').mockImplementation((async (filter: Record<string, unknown>) =>
    codes.filter((doc) => matches(doc, filter)).length) as any);
  vi.spyOn(OtpCode, 'deleteMany').mockImplementation((async (filter: Record<string, unknown>) => {
    codes = codes.filter((doc) => !matches(doc, filter));
    return {};
  }) as any);
  vi.spyOn(OtpCode, 'deleteOne').mockImplementation((async ({ _id }: { _id: number }) => {
    codes = codes.filter((doc) => doc._id !== _id);
    return {};
  }) as any);
  vi.spyOn(OtpCode, 'create').mockImplementation((async (doc: StoredCode) => {
    const record = { _id: nextId++, createdAt: new Date(), ...doc, save: async () => record };
    codes.push(record);
    return record;
  }) as any);
}

/** Captures emailed codes (test-only) and returns them in send order. */
function captureEmailedCodes() {
  const sent: string[] = [];
  vi.spyOn(EmailUtils, 'sendPasswordResetOtpEmail').mockImplementation((async (
    _to: string,
    _username: string,
    code: string
  ) => {
    sent.push(code);
  }) as any);
  return sent;
}

async function storeLegacyCode(fields: StoredCode, code = '123456') {
  codes.push({
    _id: nextId++,
    email: SHARED_EMAIL,
    code: await HashUtil.hash(code),
    attempts: 0,
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    createdAt: new Date(),
    save: async () => undefined,
    ...fields,
  });
}

// ---------------------------------------------------------------------------
// OTP realm, purpose and account isolation
// ---------------------------------------------------------------------------
describe('OTP isolation', () => {
  beforeEach(() => useCodeStore());

  it('stores realm, realm purpose, normalized email and account on every code', async () => {
    captureEmailedCodes();

    await OtpService.issueResetCode({ ...APP, email: '  Shared@Example.COM ', username: 'ada' });

    expect(codes).toHaveLength(1);
    expect(codes[0]).toMatchObject({
      realm: 'APP_USER',
      purpose: 'app:password_reset',
      email: SHARED_EMAIL,
      accountId: 'app-account-1',
    });
    expect(codes[0].code).toMatch(/^\$2[aby]\$/); // stored only as a bcrypt hash
  });

  it('rejects an app-user code on back-office verification', async () => {
    const sent = captureEmailedCodes();
    await OtpService.issueResetCode({ ...APP, username: 'ada' });

    await expect(OtpService.verifyResetCode(OFFICE, sent[0])).rejects.toThrow('Invalid or expired OTP');
    // Still valid for its own account: nothing was consumed.
    await expect(OtpService.verifyResetCode(APP, sent[0])).resolves.toBeUndefined();
  });

  it('rejects a back-office code on app-user verification', async () => {
    const sent = captureEmailedCodes();
    await OtpService.issueResetCode({ ...OFFICE, username: 'ada' });

    await expect(OtpService.verifyResetCode(APP, sent[0])).rejects.toThrow('Invalid or expired OTP');
    await expect(OtpService.verifyResetCode(OFFICE, sent[0])).resolves.toBeUndefined();
  });

  it('issuing in one realm neither deletes nor cools down the other realm', async () => {
    const sent = captureEmailedCodes();

    await OtpService.issueResetCode({ ...APP, username: 'ada' });
    await OtpService.issueResetCode({ ...OFFICE, username: 'ada' }); // no cross-realm cooldown
    await OtpService.issueResetCode({ ...APP, username: 'ada' }); // same-realm cooldown still applies

    expect(sent).toHaveLength(2);
    expect(codes.map((c) => c.realm).sort()).toEqual(['APP_USER', 'BACKOFFICE_USER']);
    await expect(OtpService.verifyResetCode(APP, sent[0])).resolves.toBeUndefined();
    await expect(OtpService.verifyResetCode(OFFICE, sent[1])).resolves.toBeUndefined();
  });

  it('binds a code to one account: another account with the same email cannot use it', async () => {
    const sent = captureEmailedCodes();
    const otherAccount = { ...APP, accountId: 'app-account-2' };
    await OtpService.issueResetCode({ ...APP, username: 'ada' });

    await expect(OtpService.verifyResetCode(otherAccount, sent[0])).rejects.toThrow('Invalid or expired OTP');
    await expect(OtpService.verifyResetCode(APP, sent[0])).resolves.toBeUndefined();
  });

  it('verification consumes only the matching code', async () => {
    const sent = captureEmailedCodes();
    await OtpService.issueResetCode({ ...APP, username: 'ada' });
    await OtpService.issueResetCode({ ...OFFICE, username: 'ada' });

    await OtpService.verifyResetCode(APP, sent[0]);

    expect(codes.map((c) => c.realm)).toEqual(['BACKOFFICE_USER']);
    await expect(OtpService.verifyResetCode(APP, sent[0])).rejects.toThrow(); // single use
  });

  it.each([
    ['a pre-migration record (no realm or account, old purpose)', { purpose: 'password_reset' }],
    ['a record without realm', { purpose: 'app:password_reset', accountId: APP.accountId }],
    ['a record without account', { realm: 'APP_USER', purpose: 'app:password_reset' }],
    ['a record with the wrong purpose', { realm: 'APP_USER', purpose: 'backoffice:password_reset', accountId: APP.accountId }],
    ['a record with the wrong realm', { realm: 'BACKOFFICE_USER', purpose: 'app:password_reset', accountId: APP.accountId }],
  ])('rejects %s', async (_label, fields) => {
    await storeLegacyCode(fields, '123456');

    await expect(OtpService.verifyResetCode(APP, '123456')).rejects.toThrow('Invalid or expired OTP');
  });

  it('refuses to issue or verify without a known realm and an account', async () => {
    captureEmailedCodes();

    await expect(
      OtpService.issueResetCode({ ...APP, realm: 'OTHER' as any, username: 'ada' })
    ).rejects.toThrow('Unknown OTP realm');
    await expect(OtpService.issueResetCode({ ...APP, accountId: ' ', username: 'ada' })).rejects.toThrow(
      'OTP account is required'
    );
    await expect(OtpService.verifyResetCode({ ...APP, accountId: '' }, '123456')).rejects.toThrow(
      'OTP account is required'
    );
    expect(codes).toEqual([]);
  });

  it('the model requires realm and account and only accepts realm purposes', () => {
    const missing = new OtpCode({ email: SHARED_EMAIL, code: 'hash', purpose: 'password_reset', expiresAt: new Date() });
    const errors = missing.validateSync()?.errors ?? {};

    expect(Object.keys(errors).sort()).toEqual(['accountId', 'purpose', 'realm']);
    expect(OTP_RESET_PURPOSE).toEqual({
      APP_USER: 'app:password_reset',
      BACKOFFICE_USER: 'backoffice:password_reset',
    });
  });

  it('declares one compound isolation index over realm, purpose, email, account and creation time', () => {
    const indexes = OtpCode.schema.indexes();
    const compound = indexes.filter(([keys]) => 'realm' in keys || 'accountId' in keys);

    expect(compound).toHaveLength(1);
    const [keys] = compound[0];
    expect(Object.entries(keys)).toEqual([
      ['realm', 1],
      ['purpose', 1],
      ['email', 1],
      ['accountId', 1],
      ['createdAt', -1],
    ]);
    // Every isolation field is a required schema path.
    for (const field of ['realm', 'purpose', 'email', 'accountId']) {
      expect(OtpCode.schema.path(field).isRequired, field).toBe(true);
    }
    // The existing single-field indexes (email lookup, createdAt TTL) are unchanged.
    expect(indexes.map(([k]) => Object.keys(k).join(','))).toEqual(
      expect.arrayContaining(['email', 'createdAt'])
    );
  });
});

// ---------------------------------------------------------------------------
// OTP_DEBUG and generic app-user reset behaviour
// ---------------------------------------------------------------------------
function captureLogs() {
  const spies = (['error', 'warn', 'info', 'debug'] as const).map((level) =>
    vi.spyOn(logger, level).mockImplementation(() => undefined)
  );
  const consoleSpies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((level) =>
    vi.spyOn(console, level).mockImplementation(() => undefined)
  );
  return () => JSON.stringify([...spies, ...consoleSpies].flatMap((spy) => spy.mock.calls), (_k, v) =>
    v instanceof Error ? { name: v.name, message: v.message } : v
  );
}

describe('OTP_DEBUG never exposes a code', () => {
  beforeEach(() => useCodeStore());

  it('returns nothing from issueResetCode and logs no code with OTP_DEBUG=true', async () => {
    vi.stubEnv('OTP_DEBUG', 'true');
    const logs = captureLogs();
    const sent = captureEmailedCodes();

    const result = await OtpService.issueResetCode({ ...APP, username: 'ada' });

    expect(result).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(logs()).not.toContain(sent[0]);
  });

  it('keeps the app reset service response free of any code with OTP_DEBUG=true', async () => {
    vi.stubEnv('OTP_DEBUG', 'true');
    const logs = captureLogs();
    const sent = captureEmailedCodes();
    vi.spyOn(AppUser, 'findOne').mockResolvedValue({ _id: 'app-account-1', email: SHARED_EMAIL, username: 'ada' } as any);

    const result = await AuthService.sendPasswordResetToken({ email: SHARED_EMAIL });

    expect(result).toEqual({ success: true, message: GENERIC });
    expect(JSON.stringify(result)).not.toContain(sent[0]);
    expect(logs()).not.toContain(sent[0]);
  });
});

describe('generic app-user reset behaviour', () => {
  it('binds the app reset to the app realm and the account found for the address', async () => {
    vi.spyOn(AppUser, 'findOne').mockResolvedValue({ _id: 'app-account-1', email: SHARED_EMAIL, username: 'ada' } as any);
    const issue = vi.spyOn(OtpService, 'issueResetCode').mockResolvedValue(undefined);
    const verify = vi.spyOn(OtpService, 'verifyResetCode').mockResolvedValue(undefined);

    await AuthService.sendPasswordResetToken({ email: SHARED_EMAIL });
    await AuthService.verifyResetOtp({ email: SHARED_EMAIL, otp: '000123' });

    expect(issue).toHaveBeenCalledWith({ realm: 'APP_USER', accountId: 'app-account-1', email: SHARED_EMAIL, username: 'ada' });
    expect(verify).toHaveBeenCalledWith({ realm: 'APP_USER', accountId: 'app-account-1', email: SHARED_EMAIL }, '000123');
  });

  it('keeps the app-user lookup unchanged: lowercased and trimmed, with no collation', async () => {
    const findOne = vi.spyOn(AppUser, 'findOne').mockResolvedValue(null as any);

    await AuthService.sendPasswordResetToken({ email: ' Shared@Example.COM ' });
    await AuthService.verifyResetOtp({ email: ' Shared@Example.COM ', otp: '000123' });

    expect(findOne.mock.calls).toEqual([[{ email: SHARED_EMAIL }], [{ email: SHARED_EMAIL }]]);
  });

  it('returns the same response for existing, unknown and mail-failure cases, logging failures server-side', async () => {
    const logs = captureLogs();
    const findOne = vi.spyOn(AppUser, 'findOne');
    const issue = vi.spyOn(OtpService, 'issueResetCode');

    findOne.mockResolvedValueOnce(null as any);
    const unknown = await AuthService.sendPasswordResetToken({ email: 'nobody@example.com' });

    findOne.mockResolvedValueOnce({ _id: 'app-account-1', email: SHARED_EMAIL, username: 'ada' } as any);
    issue.mockResolvedValueOnce(undefined);
    const existing = await AuthService.sendPasswordResetToken({ email: SHARED_EMAIL });

    findOne.mockResolvedValueOnce({ _id: 'app-account-1', email: SHARED_EMAIL, username: 'ada' } as any);
    issue.mockRejectedValueOnce(new Error('Failed to send password reset email'));
    const mailFailure = await AuthService.sendPasswordResetToken({ email: SHARED_EMAIL });

    expect(unknown).toEqual({ success: true, message: GENERIC });
    expect(existing).toEqual(unknown);
    expect(mailFailure).toEqual(unknown);
    expect(logger.error).toHaveBeenCalledWith('App password reset request failed', {
      error: 'Failed to send password reset email',
    });
    expect(logs()).not.toMatch(/provider|accesskey/i);
  });
});

// ---------------------------------------------------------------------------
// Back-office reset lookups: normalized email, case-insensitive match
// ---------------------------------------------------------------------------
describe('back-office reset email normalization', () => {
  const OFFICE_ACCOUNT = { _id: 'office-account-1', email: 'Ada@Example.com', username: 'ada' };
  const CASE_INSENSITIVE = { locale: 'en', strength: 2 };

  /** Stubs BackofficeUser.findOne(filter).collation(options) and records both. */
  function stubOfficeLookup(result: unknown) {
    const collation = vi.fn().mockResolvedValue(result);
    const findOne = vi.spyOn(BackofficeUser, 'findOne').mockReturnValue({ collation } as any);
    return { findOne, collation };
  }

  it('resolves a mixed-case reset request and issues for the normalized address', async () => {
    const lookup = stubOfficeLookup(OFFICE_ACCOUNT);
    const issue = vi.spyOn(OtpService, 'issueResetCode').mockResolvedValue(undefined);

    const result = await BackofficeUserService.sendPasswordResetToken('  ADA@Example.COM ');

    expect(result).toEqual({ message: GENERIC });
    expect(lookup.findOne).toHaveBeenCalledWith({ email: 'ada@example.com' });
    expect(lookup.collation).toHaveBeenCalledWith(CASE_INSENSITIVE);
    expect(issue).toHaveBeenCalledWith({
      realm: 'BACKOFFICE_USER',
      accountId: 'office-account-1',
      email: 'ada@example.com',
      username: 'ada',
    });
  });

  it('resolves a mixed-case verification and verifies for the normalized address', async () => {
    const lookup = stubOfficeLookup(OFFICE_ACCOUNT);
    const verify = vi.spyOn(OtpService, 'verifyResetCode').mockResolvedValue(undefined);

    const result = await BackofficeUserService.verifyResetOtp(' ada@EXAMPLE.com', '000123');

    expect(result.message).toBe('OTP verified successfully');
    expect(lookup.findOne).toHaveBeenCalledWith({ email: 'ada@example.com' });
    expect(lookup.collation).toHaveBeenCalledWith(CASE_INSENSITIVE);
    expect(verify).toHaveBeenCalledWith(
      { realm: 'BACKOFFICE_USER', accountId: 'office-account-1', email: 'ada@example.com' },
      '000123'
    );
  });

  it('never filters by a raw or mixed-case address in either reset path', async () => {
    const lookup = stubOfficeLookup(null);

    await BackofficeUserService.sendPasswordResetToken(' Mixed.Case@Example.ORG ');
    await expect(BackofficeUserService.verifyResetOtp('MIXED.case@example.org ', '000123')).rejects.toThrow(
      'Invalid or expired OTP'
    );

    for (const [filter] of lookup.findOne.mock.calls) {
      expect(filter).toEqual({ email: 'mixed.case@example.org' });
    }
    expect(lookup.findOne).toHaveBeenCalledTimes(2);
    expect(lookup.collation).toHaveBeenCalledTimes(2);
  });

  it('keeps the generic response for existing, unknown and mail-failure cases', async () => {
    captureLogs();
    const issue = vi.spyOn(OtpService, 'issueResetCode');

    stubOfficeLookup(null);
    const unknown = await BackofficeUserService.sendPasswordResetToken('nobody@example.com');

    stubOfficeLookup(OFFICE_ACCOUNT);
    issue.mockResolvedValueOnce(undefined);
    const existing = await BackofficeUserService.sendPasswordResetToken('ADA@example.com');

    stubOfficeLookup(OFFICE_ACCOUNT);
    issue.mockRejectedValueOnce(new Error('Failed to send password reset email'));
    const mailFailure = await BackofficeUserService.sendPasswordResetToken('ada@example.com');

    expect(unknown).toEqual({ message: GENERIC });
    expect(existing).toEqual(unknown);
    expect(mailFailure).toEqual(unknown);
  });
});

// ---------------------------------------------------------------------------
// Reset routes through the real app: per-address and per-IP limits
// ---------------------------------------------------------------------------
const FIXED_NOW = Date.UTC(2026, 11, 7, 10, 20, 0); // 40 minutes before the hour ends
const buckets = new Map<string, number>();

function useBucketStore() {
  buckets.clear();
  vi.spyOn(AuthRateLimitBucket, 'findOneAndUpdate').mockImplementation(((filter: any, update: any) => ({
    lean: async () => {
      const count = (buckets.get(filter.bucketKey) ?? 0) + (update?.$inc?.count ?? 0);
      buckets.set(filter.bucketKey, count);
      return { count };
    },
  })) as any);
}

async function withApp(run: (send: (path: string, init: { body?: unknown; ip: string; query?: string }) => Promise<{ status: number; body: any; retryAfter: string | null }>) => Promise<void>) {
  // One trusted proxy hop so each request can present its own client IP.
  const app = createApp({ ...process.env, FRONTEND_URL: 'https://app.example.com', NODE_ENV: 'production', TRUST_PROXY_HOPS: '1' });
  const server: Server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as any).port}/api/v1`;
  try {
    await run(async (path, { body, ip, query }) => {
      const res = await fetch(`${base}${path}${query ?? ''}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
        body: JSON.stringify(body ?? {}),
      });
      const text = await res.text();
      return { status: res.status, body: text ? JSON.parse(text) : undefined, retryAfter: res.headers.get('retry-after') };
    });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
}

const APP_RESET = '/auth/request-reset';
const OFFICE_RESET = '/backoffice-users/forgot-password';
const ip = (i: number) => `198.51.100.${i + 1}`;

describe('public reset-request limits', () => {
  beforeEach(() => {
    useBucketStore();
    vi.spyOn(Date, 'now').mockReturnValue(FIXED_NOW);
  });

  it('allows 10 requests per address per hour and answers the 11th with 429 and Retry-After', async () => {
    vi.spyOn(AuthService, 'sendPasswordResetToken').mockResolvedValue({ success: true, message: GENERIC });

    await withApp(async (send) => {
      const statuses: number[] = [];
      for (let i = 0; i < 10; i += 1) {
        statuses.push((await send(APP_RESET, { body: { email: 'limit@example.com' }, ip: ip(i) })).status);
      }
      const blocked = await send(APP_RESET, { body: { email: 'limit@example.com' }, ip: ip(10) });

      expect(statuses).toEqual(Array(10).fill(200));
      expect(blocked.status).toBe(429);
      expect(blocked.body).toEqual({ success: false, message: 'Too many requests. Please try again later.' });
      expect(blocked.retryAfter).toMatch(/^[1-9]\d*$/);
      expect(Number(blocked.retryAfter)).toBe(40 * 60); // seconds left in the fixed hour
    });
  });

  it('counts unknown and existing addresses the same way, before any account lookup', async () => {
    const findOne = vi.spyOn(AppUser, 'findOne').mockImplementation((async (filter: { email: string }) =>
      filter.email === 'known@example.com'
        ? { _id: 'app-account-1', email: 'known@example.com', username: 'ada' }
        : null) as any);
    vi.spyOn(OtpService, 'issueResetCode').mockResolvedValue(undefined);

    await withApp(async (send) => {
      for (const address of ['known@example.com', 'unknown@example.com']) {
        const responses = [];
        for (let i = 0; i < 11; i += 1) responses.push(await send(APP_RESET, { body: { email: address }, ip: ip(i) }));

        expect(responses.slice(0, 10).map((r) => r.status)).toEqual(Array(10).fill(200));
        expect(new Set(responses.slice(0, 10).map((r) => JSON.stringify(r.body))).size).toBe(1);
        expect(responses.slice(0, 10)[0].body).toEqual({ success: true, message: GENERIC });
        expect(responses[10].status).toBe(429);
      }
      // The 11th request for each address never reached the account lookup.
      expect(findOne).toHaveBeenCalledTimes(20);
    });
  });

  it('shares the address limit across app-user and back-office resets, normalizing trim plus case', async () => {
    vi.spyOn(AuthService, 'sendPasswordResetToken').mockResolvedValue({ success: true, message: GENERIC });
    vi.spyOn(BackofficeUserService, 'sendPasswordResetToken').mockResolvedValue({ message: GENERIC });

    await withApp(async (send) => {
      const statuses: number[] = [];
      for (let i = 0; i < 5; i += 1) {
        statuses.push((await send(APP_RESET, { body: { email: 'Mixed@Example.com' }, ip: ip(i) })).status);
      }
      for (let i = 5; i < 10; i += 1) {
        // The back-office schema only trims; the limiter still lowercases.
        statuses.push((await send(OFFICE_RESET, { body: { email: '  MIXED@EXAMPLE.COM ' }, ip: ip(i) })).status);
      }
      const appBlocked = await send(APP_RESET, { body: { email: 'mixed@example.com' }, ip: ip(10) });
      const officeBlocked = await send(OFFICE_RESET, { body: { email: 'mixed@example.com' }, ip: ip(11) });

      expect(statuses).toEqual(Array(10).fill(200));
      expect(appBlocked.status).toBe(429);
      expect(officeBlocked.status).toBe(429);
      expect(officeBlocked.retryAfter).toMatch(/^[1-9]\d*$/);
      // A different address is unaffected.
      expect((await send(OFFICE_RESET, { body: { email: 'other@example.com' }, ip: ip(12) })).status).toBe(200);
    });
  });

  it('stores only hashed bucket keys, never the address', async () => {
    vi.spyOn(AuthService, 'sendPasswordResetToken').mockResolvedValue({ success: true, message: GENERIC });

    await withApp(async (send) => {
      await send(APP_RESET, { body: { email: 'private@example.com' }, ip: ip(0) });
    });

    const windowStart = Math.floor(FIXED_NOW / 3_600_000) * 3_600_000;
    const addressHash = createHash('sha256').update('private@example.com').digest('hex');
    const expectedKey = createHash('sha256')
      .update(`${RESET_REQUEST_ADDRESS_LIMIT.bucketName}:address:${addressHash}:${windowStart}`)
      .digest('hex');
    expect([...buckets.keys()]).toContain(expectedKey);
    for (const key of buckets.keys()) {
      expect(key).toMatch(/^[a-f0-9]{64}$/);
      expect(key).not.toContain('private');
    }
  });

  it('keeps the existing per-IP limits (5 per 15 minutes) on both reset routes', async () => {
    vi.spyOn(AuthService, 'sendPasswordResetToken').mockResolvedValue({ success: true, message: GENERIC });
    vi.spyOn(BackofficeUserService, 'sendPasswordResetToken').mockResolvedValue({ message: GENERIC });

    await withApp(async (send) => {
      for (const path of [APP_RESET, OFFICE_RESET]) {
        const statuses: number[] = [];
        for (let i = 0; i < 6; i += 1) {
          statuses.push((await send(path, { body: { email: `ip-${path.length}-${i}@example.com` }, ip: '203.0.113.9' })).status);
        }
        expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
      }
    });

    // The IP bucket key format is unchanged: sha256(bucketName:clientIp:windowStart).
    const ipWindow = Math.floor(FIXED_NOW / 900_000) * 900_000;
    const ipKey = createHash('sha256').update(`app-reset-request:203.0.113.9:${ipWindow}`).digest('hex');
    expect(buckets.get(ipKey)).toBe(6);
  });

  it('keeps the Email, email and query-email aliases on the app route, each counted by address', async () => {
    const service = vi.spyOn(AuthService, 'sendPasswordResetToken').mockResolvedValue({ success: true, message: GENERIC });

    await withApp(async (send) => {
      expect((await send(APP_RESET, { body: { Email: 'Alias@Example.com' }, ip: ip(0) })).status).toBe(200);
      expect((await send(APP_RESET, { body: { email: 'alias@example.com' }, ip: ip(1) })).status).toBe(200);
      expect((await send(APP_RESET, { query: '?email=alias%40example.com', ip: ip(2) })).status).toBe(200);
    });

    expect(service.mock.calls.map(([request]) => request)).toEqual([
      { email: 'alias@example.com' },
      { email: 'alias@example.com' },
      { email: 'alias@example.com' },
    ]);
    const windowStart = Math.floor(FIXED_NOW / 3_600_000) * 3_600_000;
    const addressHash = createHash('sha256').update('alias@example.com').digest('hex');
    const key = createHash('sha256')
      .update(`${RESET_REQUEST_ADDRESS_LIMIT.bucketName}:address:${addressHash}:${windowStart}`)
      .digest('hex');
    expect(buckets.get(key)).toBe(3);
  });

  it('does not count invalid requests', async () => {
    const service = vi.spyOn(AuthService, 'sendPasswordResetToken').mockResolvedValue({ success: true, message: GENERIC });

    await withApp(async (send) => {
      expect((await send(APP_RESET, { body: { email: 'not-an-email' }, ip: ip(0) })).status).toBe(400);
    });

    expect(service).not.toHaveBeenCalled();
    // Only the per-IP bucket was counted; no address bucket exists.
    expect(buckets.size).toBe(1);
  });

  it('fails closed with 503 when the address counter cannot be updated', async () => {
    const service = vi.spyOn(BackofficeUserService, 'sendPasswordResetToken').mockResolvedValue({ message: GENERIC });
    const windowStart = Math.floor(FIXED_NOW / 3_600_000) * 3_600_000;
    const addressHash = createHash('sha256').update('down@example.com').digest('hex');
    const addressKey = createHash('sha256')
      .update(`${RESET_REQUEST_ADDRESS_LIMIT.bucketName}:address:${addressHash}:${windowStart}`)
      .digest('hex');
    // The per-IP bucket still works; only the address bucket fails.
    vi.mocked(AuthRateLimitBucket.findOneAndUpdate).mockImplementation(((filter: any, update: any) => ({
      lean: async () => {
        if (filter.bucketKey === addressKey) throw new Error('database unavailable');
        const count = (buckets.get(filter.bucketKey) ?? 0) + (update?.$inc?.count ?? 0);
        buckets.set(filter.bucketKey, count);
        return { count };
      },
    })) as any);

    await withApp(async (send) => {
      const unavailable = await send(OFFICE_RESET, { body: { email: 'down@example.com' }, ip: ip(1) });

      expect(unavailable.status).toBe(503);
      expect(unavailable.body).toEqual({ success: false, message: 'Authentication service temporarily unavailable.' });
    });
    expect(service).not.toHaveBeenCalled();
  });

  it('keeps the existing authRateLimit middleware behaviour', async () => {
    const res: any = { headers: {} };
    res.status = vi.fn(() => res);
    res.json = vi.fn(() => res);
    res.setHeader = vi.fn((name: string, value: string) => ((res.headers[name] = value), res));
    const next = vi.fn();
    const limiter = authRateLimit('app-login', 2, 60_000);
    const req: any = { ip: '192.0.2.5', socket: {} };

    await limiter(req, res, next);
    await limiter(req, res, next);
    await limiter(req, res, next);

    expect(next).toHaveBeenCalledTimes(2);
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.headers['Retry-After']).toMatch(/^[1-9]\d*$/);
    expect(limiter.name).toBe('authRateLimitMiddleware');
  });
});

// ---------------------------------------------------------------------------
// Route contracts and OpenAPI
// ---------------------------------------------------------------------------
describe('reset route contracts and OpenAPI', () => {
  const paths = (swaggerSpec as any).paths;

  it.each([
    ['/auth/request-reset'],
    ['/backoffice-users/forgot-password'],
  ])('%s documents the generic response, address limit, Retry-After and 503', (path) => {
    const responses = paths[path].post.responses;

    expect(responses['200'].description).toMatch(/never include/i);
    expect(responses['429'].description).toMatch(/5 requests from this\s+client IP in 15 minutes/);
    expect(responses['429'].description).toMatch(/10 requests for this email\s+address in the current hour/);
    expect(responses['429'].headers['Retry-After'].schema).toEqual({ type: 'integer', minimum: 1 });
    expect(responses['503']).toBeDefined();
  });

  it('leaves the verify and reset-password contracts unchanged', () => {
    for (const path of ['/auth/verify-reset-otp', '/auth/reset-password', '/backoffice-users/verify-reset-otp', '/backoffice-users/reset-password']) {
      expect(Object.keys(paths[path].post.responses).sort(), path).toEqual(
        expect.arrayContaining(['200', '400', '429'])
      );
      expect(paths[path].post.responses['429'].headers, path).toBeUndefined();
    }
  });
});
