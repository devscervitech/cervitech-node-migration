import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';
import { connectDatabase } from '../../src/config/database';
import { formatAccessLevelForDisplay } from '../../scripts/lib/accessLevelDisplay';

// The scripts run their main() when imported. Every database touchpoint is
// replaced with a test double, so nothing here contacts a MongoDB server.
vi.mock('../../src/config/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/config/database')>()),
  connectDatabase: vi.fn().mockResolvedValue(undefined),
}));

const models = vi.hoisted(() => ({
  backofficeUser: { countDocuments: vi.fn(), aggregate: vi.fn(), updateMany: vi.fn() },
  securityState: { findById: vi.fn(), updateOne: vi.fn() },
  appUser: {
    countDocuments: vi.fn(),
    aggregate: vi.fn(),
    updateMany: vi.fn(),
    bulkWrite: vi.fn(),
    // Driver collection used by the B17 identity migration.
    collection: { find: vi.fn(), updateOne: vi.fn(), indexes: vi.fn() },
  },
  neckAngleRecord: { aggregate: vi.fn() },
  goal: { aggregate: vi.fn() },
  jobRun: {
    find: vi.fn(),
    findOne: vi.fn(),
    findOneAndUpdate: vi.fn(),
    updateOne: vi.fn(),
    create: vi.fn(),
  },
}));

vi.mock('../../src/models/BackOfficeUser', () => ({ default: models.backofficeUser }));
vi.mock('../../src/models/BackofficeSecurityState', () => ({
  default: models.securityState,
  ACTIVE_BACKOFFICE_ADMIN_STATE_ID: 'active-backoffice-admins',
}));
vi.mock('../../src/models/AppUser', () => ({ default: models.appUser }));
vi.mock('../../src/models/JobRun', () => ({ default: models.jobRun }));
vi.mock('../../src/models/NeckAngleRecord', () => ({ NeckAngleRecordModel: models.neckAngleRecord }));
vi.mock('../../src/models/Goal', () => ({ Goal: models.goal }));

const ROOT = path.resolve(__dirname, '../..');
const DB_PASSWORD = 'fake-script-db-password';
const ESCAPE_SEQUENCE_VALUE = 'admin\u001b[2J\u001b]0;pwned\u0007';
const EMAIL_VALUE = 'victim@example.com';
const withheld = (value: string) =>
  `<withheld ${value.length}-character value outside A-Z a-z 0-9 space _ . ->`;

// Static importers (each import runs the script's main()).
const SCRIPTS = {
  'audit-backoffice-passwords.ts': () => import('../../scripts/audit-backoffice-passwords'),
  'migrate-backoffice-access-levels.ts': () =>
    import('../../scripts/migrate-backoffice-access-levels'),
  'migrate-app-user-prompt.ts': () => import('../../scripts/migrate-app-user-prompt'),
  'audit-monthly-reminder-deletions.ts': () =>
    import('../../scripts/audit-monthly-reminder-deletions'),
  'report-reminder-runs.ts': () => import('../../scripts/report-reminder-runs'),
  'backfill-app-user-last-seen.ts': () => import('../../scripts/backfill-app-user-last-seen'),
  'migrate-app-user-identities.ts': () => import('../../scripts/migrate-app-user-identities'),
  'audit-neck-angle-duplicates.ts': () => import('../../scripts/audit-neck-angle-duplicates'),
  'audit-duplicate-push-tokens.ts': () => import('../../scripts/audit-duplicate-push-tokens'),
};
const MONGODB_URI = `mongodb://ops-user:${DB_PASSWORD}@db.internal:27017/cervitech?authSource=admin`;

const DATABASE_CLIENTS = [
  'src/server.ts',
  'scripts/bootstrap-backoffice-admin.ts',
  'scripts/audit-backoffice-passwords.ts',
  'scripts/migrate-backoffice-access-levels.ts',
  'scripts/migrate-app-user-prompt.ts',
  'scripts/grant-premium.ts',
  'scripts/audit-monthly-reminder-deletions.ts',
  'scripts/report-reminder-runs.ts',
  'scripts/backfill-app-user-last-seen.ts',
  'scripts/migrate-app-user-identities.ts',
  'scripts/audit-neck-angle-duplicates.ts',
  'scripts/audit-duplicate-push-tokens.ts',
];

function typescriptFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) return typescriptFiles(full);
    return full.endsWith('.ts') ? [full] : [];
  });
}

describe('shared database configuration usage', () => {
  it.each(DATABASE_CLIENTS)('%s connects only through src/config/database', (file) => {
    const source = readFileSync(path.join(ROOT, file), 'utf8');

    expect(source).toMatch(/from '(\.\/|\.\.\/src\/)config\/database'/);
    expect(source).toMatch(/\bconnectDatabase\(/);
    expect(source).not.toMatch(/mongoose\.connect\(|createConnection\(|new MongoClient\(/);
  });

  it('names the application database in exactly one source file', () => {
    const withLiteral = [...typescriptFiles(path.join(ROOT, 'src')), ...typescriptFiles(path.join(ROOT, 'scripts'))]
      .filter((file) => readFileSync(file, 'utf8').includes('cervitechdb'))
      .map((file) => path.relative(ROOT, file).split(path.sep).join('/'));

    expect(withLiteral).toEqual(['src/config/database.ts']);
  });
});

describe('formatAccessLevelForDisplay', () => {
  it.each([
    ['ADMIN', '"ADMIN"'],
    ['OPERATOR', '"OPERATOR"'],
    ['legacy admin', '"legacy admin"'],
    [' admin ', '" admin "'],
    ['super_admin.v2-old', '"super_admin.v2-old"'],
  ])('shows the displayable value %j as a quoted key', (value, expected) => {
    expect(formatAccessLevelForDisplay(value)).toBe(expected);
  });

  it('distinguishes missing, empty and non-string values', () => {
    expect(formatAccessLevelForDisplay(null)).toBe('<missing>');
    expect(formatAccessLevelForDisplay(undefined)).toBe('<missing>');
    expect(formatAccessLevelForDisplay('')).toBe('<empty string>');
    expect(formatAccessLevelForDisplay(42)).toBe('<withheld non-string value (number)>');
    expect(formatAccessLevelForDisplay({ $gt: '' })).toBe('<withheld non-string value (object)>');
  });

  it.each([
    ['a terminal escape sequence', 'admin\u001b[2J\u001b]0;pwned\u0007'],
    ['a line break', 'admin\nFAKE: line'],
    ['a bidi override', 'nimda\u202EADMIN'],
    ['a zero-width character', 'AD\u200bMIN'],
    ['an email address', 'victim@example.com'],
    ['quotes and backslashes', 'adm"in\\'],
    ['the placeholder text for missing values', '<missing>'],
    ['more than 40 characters', 'a'.repeat(41)],
  ])('withholds a value containing %s and reports only its length', (_label, value) => {
    const shown = formatAccessLevelForDisplay(value);

    expect(shown).toBe(
      `<withheld ${value.length}-character value outside A-Z a-z 0-9 space _ . ->`
    );
    expect(shown).not.toContain(value);
  });
});

describe('operational scripts (test doubles, no database)', () => {
  let output: () => string;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('MONGODB_URI', MONGODB_URI);
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    output = () => [...log.mock.calls, ...error.mock.calls].map((call) => call.join(' ')).join('\n');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  /** Imports a script (which runs it) and waits until it disconnects. */
  async function runScript(script: keyof typeof SCRIPTS, args: string[] = []) {
    const disconnect = vi.spyOn(mongoose, 'disconnect').mockResolvedValue(undefined);
    const originalArgv = process.argv;
    process.argv = [originalArgv[0], script, ...args];
    try {
      vi.resetModules();
      await SCRIPTS[script]();
      await vi.waitFor(() => expect(disconnect).toHaveBeenCalledOnce());
    } finally {
      process.argv = originalArgv;
    }
  }

  function expectNoSensitiveOutput(text: string) {
    expect(text).not.toContain(DB_PASSWORD);
    expect(text).not.toContain('db.internal');
    expect(text).not.toContain('ops-user');
    expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f\u200b\u202E]/);
    expect(text).not.toContain('@');
  }

  describe('audit-backoffice-passwords', () => {
    beforeEach(() => {
      models.backofficeUser.countDocuments.mockImplementation(async (filter?: Record<string, unknown>) => {
        if (!filter) return 7;
        if ('$or' in filter) return 0;
        if ('password' in filter) return 1;
        return 1; // active ADMIN accounts
      });
      models.backofficeUser.aggregate.mockResolvedValue([
        { _id: null, count: 1 },
        { _id: 'ADMIN', count: 1 },
        { _id: 'legacy admin', count: 2 },
        { _id: ESCAPE_SEQUENCE_VALUE, count: 1 },
        { _id: EMAIL_VALUE, count: 1 },
        { _id: 42, count: 1 },
      ]);
      models.securityState.findById.mockReturnValue({
        lean: () => Promise.resolve({ activeAdminCount: 1, adminMutationLocked: false }),
      });
    });

    it('connects to cervitechdb with automatic collection and index creation disabled', async () => {
      await runScript('audit-backoffice-passwords.ts');

      expect(connectDatabase).toHaveBeenCalledOnce();
      expect(connectDatabase).toHaveBeenCalledWith(MONGODB_URI, {
        autoCreateCollectionsAndIndexes: false,
      });
      expect(output()).toContain('Target database: cervitechdb');
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('prints sanitized access levels and an accurate completion message', async () => {
      await runScript('audit-backoffice-passwords.ts');
      const text = output();

      expect(text).toContain('  <missing>: 1');
      expect(text).toContain('  "ADMIN": 1');
      expect(text).toContain('  "legacy admin": 2');
      expect(text).toContain(`  ${withheld(ESCAPE_SEQUENCE_VALUE)}: 1`);
      expect(text).toContain(`  ${withheld(EMAIL_VALUE)}: 1`);
      expect(text).toContain('  <withheld non-string value (number)>: 1');
      expect(text).toContain('Active ADMIN accounts: 1');
      expect(text).toMatch(/Audit complete: .* in cervitechdb\. Only read queries were issued/);
      expect(text).not.toContain('No database writes were performed');
      expectNoSensitiveOutput(text);
    });

    it('issues only read queries', async () => {
      await runScript('audit-backoffice-passwords.ts');

      expect(models.backofficeUser.updateMany).not.toHaveBeenCalled();
      expect(models.securityState.updateOne).not.toHaveBeenCalled();
    });

    it('does not connect or echo the value when MONGODB_URI is not a MongoDB URI', async () => {
      vi.stubEnv('MONGODB_URI', `https://ops-user:${DB_PASSWORD}@db.internal`);
      vi.resetModules();
      await SCRIPTS['audit-backoffice-passwords.ts']();
      await vi.waitFor(() => expect(process.exitCode).toBe(1));

      expect(connectDatabase).not.toHaveBeenCalled();
      expect(output()).toContain('No connection was attempted.');
      expectNoSensitiveOutput(output());
    });
  });

  describe('migrate-backoffice-access-levels', () => {
    beforeEach(() => {
      vi.stubEnv('BACKOFFICE_ACCESS_LEVEL_MAP', JSON.stringify({ 'legacy admin': 'OPERATOR' }));
      models.backofficeUser.countDocuments.mockResolvedValue(1);
      models.backofficeUser.updateMany.mockResolvedValue({ matchedCount: 2, modifiedCount: 2 });
      models.securityState.updateOne.mockResolvedValue({ acknowledged: true });
    });

    it('dry run: inspection connection, sanitized plan, unmapped values block --apply, no writes', async () => {
      models.backofficeUser.aggregate.mockResolvedValue([
        { _id: 'ADMIN', count: 1 },
        { _id: 'legacy admin', count: 2 },
        { _id: 'adm\u001b[31min', count: 1 },
      ]);

      await runScript('migrate-backoffice-access-levels.ts');
      const text = output();

      expect(connectDatabase).toHaveBeenCalledWith(MONGODB_URI, {
        autoCreateCollectionsAndIndexes: false,
      });
      expect(text).toContain('Target database: cervitechdb');
      expect(text).toContain('Mode: DRY RUN');
      expect(text).toContain('  "ADMIN": 1 account(s) -> ADMIN');
      expect(text).toContain('  "legacy admin": 2 account(s) -> OPERATOR');
      expect(text).toContain(
        '  <withheld 10-character value outside A-Z a-z 0-9 space _ . ->: 1 account(s) -> UNMAPPED'
      );
      expect(process.exitCode).toBe(1);
      expect(models.backofficeUser.updateMany).not.toHaveBeenCalled();
      expect(models.securityState.updateOne).not.toHaveBeenCalled();
      expectNoSensitiveOutput(text);
    });

    it('dry run with every value mapped still writes nothing', async () => {
      models.backofficeUser.aggregate.mockResolvedValue([
        { _id: 'ADMIN', count: 1 },
        { _id: 'legacy admin', count: 2 },
      ]);

      await runScript('migrate-backoffice-access-levels.ts');

      expect(output()).toContain('Dry run only.');
      expect(process.exitCode ?? 0).toBe(0);
      expect(models.backofficeUser.updateMany).not.toHaveBeenCalled();
      expect(models.securityState.updateOne).not.toHaveBeenCalled();
    });

    it('--apply keeps its previous connection behaviour and mapping writes', async () => {
      models.backofficeUser.aggregate.mockResolvedValue([
        { _id: 'ADMIN', count: 1 },
        { _id: 'legacy admin', count: 2 },
      ]);

      await runScript('migrate-backoffice-access-levels.ts', ['--apply']);

      expect(connectDatabase).toHaveBeenCalledWith(MONGODB_URI, {
        autoCreateCollectionsAndIndexes: true,
      });
      expect(models.backofficeUser.updateMany).toHaveBeenCalledOnce();
      expect(models.backofficeUser.updateMany).toHaveBeenCalledWith(
        { accessLevel: 'legacy admin' },
        { $set: { accessLevel: 'OPERATOR' } },
        { runValidators: true }
      );
      expect(models.securityState.updateOne).toHaveBeenCalledWith(
        { _id: 'active-backoffice-admins' },
        { $set: { activeAdminCount: 1, adminMutationLocked: false } },
        { upsert: true }
      );
    });
  });

  describe('migrate-app-user-prompt', () => {
    beforeEach(() => {
      models.appUser.countDocuments.mockResolvedValue(3);
      models.appUser.aggregate.mockResolvedValue([{ _id: 0, count: 3 }]);
      models.appUser.updateMany.mockResolvedValue({ matchedCount: 3, modifiedCount: 3 });
    });

    it('dry run connects to cervitechdb without automatic collection or index creation', async () => {
      await runScript('migrate-app-user-prompt.ts');

      expect(connectDatabase).toHaveBeenCalledWith(MONGODB_URI, {
        autoCreateCollectionsAndIndexes: false,
      });
      expect(output()).toContain('Target database: cervitechdb');
      expect(models.appUser.updateMany).not.toHaveBeenCalled();
    });

    it('--apply keeps the default connection behaviour', async () => {
      models.appUser.countDocuments
        .mockResolvedValueOnce(3) // total
        .mockResolvedValueOnce(3) // affected
        .mockResolvedValueOnce(0); // remaining

      await runScript('migrate-app-user-prompt.ts', ['--apply']);

      expect(connectDatabase).toHaveBeenCalledWith(MONGODB_URI, {
        autoCreateCollectionsAndIndexes: true,
      });
      expect(models.appUser.updateMany).toHaveBeenCalledOnce();
    });
  });

  describe('audit-monthly-reminder-deletions', () => {
    const NOVEMBER_RUN = {
      status: 'completed',
      startedAt: new Date('2026-11-14T09:00:00Z'),
      totalFound: 40,
      sent: 39,
      failed: 1,
    };
    const DECEMBER_RUN = {
      status: 'completed',
      startedAt: new Date('2026-12-01T00:05:00Z'),
      totalFound: 52,
      sent: 50,
      failed: 2,
    };

    /** The pre-fix monthly reminder recipient filter, restricted to soft-deleted accounts. */
    const deletedRecipientFilter = (cutoff: Date) => ({
      email: { $exists: true, $ne: null },
      deleted: true,
      $or: [{ lastLoginDateTime: { $lt: cutoff } }, { lastLoginDateTime: { $exists: false } }],
    });

    /** JobRun.findOne(...).lean() resolves to the run stored for the queried monthKey, or null. */
    function mockRuns(runs: Record<string, Record<string, unknown>>) {
      models.jobRun.findOne.mockImplementation(({ monthKey }: { monthKey: string }) => ({
        lean: () => Promise.resolve(runs[monthKey] ?? null),
      }));
    }

    /** Imports the script with the given arguments and waits for a failing exit code. */
    async function runExpectingEarlyExit(args: string[] = []) {
      const originalArgv = process.argv;
      process.argv = [originalArgv[0], 'audit-monthly-reminder-deletions.ts', ...args];
      try {
        vi.resetModules();
        await SCRIPTS['audit-monthly-reminder-deletions.ts']();
        await vi.waitFor(() => expect(process.exitCode).toBe(1));
      } finally {
        process.argv = originalArgv;
      }
    }

    beforeEach(() => {
      // Drop implementations and queued values left by the other script suites.
      models.jobRun.findOne.mockReset();
      models.appUser.countDocuments.mockReset();
      mockRuns({ '2026-11': NOVEMBER_RUN, '2026-12': DECEMBER_RUN });
      models.appUser.countDocuments.mockResolvedValue(0);
    });

    it('connects to cervitechdb with automatic collection and index creation disabled', async () => {
      await runScript('audit-monthly-reminder-deletions.ts');

      expect(connectDatabase).toHaveBeenCalledOnce();
      expect(connectDatabase).toHaveBeenCalledWith(MONGODB_URI, {
        autoCreateCollectionsAndIndexes: false,
      });
      expect(output()).toContain('Target database: cervitechdb');
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('reports each month run status, totals and soft-deleted matches at startedAt minus 30 days', async () => {
      models.appUser.countDocuments.mockResolvedValueOnce(3).mockResolvedValueOnce(5);

      await runScript('audit-monthly-reminder-deletions.ts');
      const text = output();

      expect(text).toContain(
        [
          '2026-11: run status completed, started 2026-11-14T09:00:00.000Z',
          '  Recorded totals: totalFound=40, sent=39, failed=1',
          '  Soft-deleted accounts matching the run recipient filter (inactive since before 2026-10-15T09:00:00.000Z): 3 (estimate)',
        ].join('\n')
      );
      expect(text).toContain(
        [
          '2026-12: run status completed, started 2026-12-01T00:05:00.000Z',
          '  Recorded totals: totalFound=52, sent=50, failed=2',
          '  Soft-deleted accounts matching the run recipient filter (inactive since before 2026-11-01T00:05:00.000Z): 5 (estimate)',
        ].join('\n')
      );
      expect(text).toContain('Estimate caveat:');

      expect(models.jobRun.findOne).toHaveBeenCalledTimes(2);
      expect(models.jobRun.findOne).toHaveBeenNthCalledWith(1, { job: 'monthlyReminder', monthKey: '2026-11' });
      expect(models.jobRun.findOne).toHaveBeenNthCalledWith(2, { job: 'monthlyReminder', monthKey: '2026-12' });
      // Cutoffs are each run's startedAt minus exactly 30 days.
      expect(models.appUser.countDocuments).toHaveBeenCalledTimes(2);
      expect(models.appUser.countDocuments).toHaveBeenNthCalledWith(
        1,
        deletedRecipientFilter(new Date('2026-10-15T09:00:00.000Z'))
      );
      expect(models.appUser.countDocuments).toHaveBeenNthCalledWith(
        2,
        deletedRecipientFilter(new Date('2026-11-01T00:05:00.000Z'))
      );
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('reports a month with no recorded run and does not count accounts for it', async () => {
      mockRuns({ '2026-11': NOVEMBER_RUN });
      models.appUser.countDocuments.mockResolvedValue(3);

      await runScript('audit-monthly-reminder-deletions.ts');
      const text = output();

      expect(text).toContain('2026-12: no run recorded for 2026-12');
      expect(text).toContain('  Recorded totals: totalFound=40, sent=39, failed=1');
      expect(models.appUser.countDocuments).toHaveBeenCalledOnce();
      expect(models.appUser.countDocuments).toHaveBeenCalledWith(
        deletedRecipientFilter(new Date('2026-10-15T09:00:00.000Z'))
      );
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('issues only read queries', async () => {
      await runScript('audit-monthly-reminder-deletions.ts');

      expect(models.jobRun.updateOne).not.toHaveBeenCalled();
      expect(models.jobRun.create).not.toHaveBeenCalled();
      expect(models.appUser.updateMany).not.toHaveBeenCalled();
    });

    it('withholds unexpected stored values and prints no email address or connection details', async () => {
      mockRuns({
        '2026-11': { ...NOVEMBER_RUN, status: EMAIL_VALUE },
        '2026-12': { ...DECEMBER_RUN, status: ESCAPE_SEQUENCE_VALUE, totalFound: EMAIL_VALUE },
      });

      await runScript('audit-monthly-reminder-deletions.ts');
      const text = output();

      expect(text).toContain('2026-11: run status <unrecognized>, started 2026-11-14T09:00:00.000Z');
      expect(text).toContain('2026-12: run status <unrecognized>, started 2026-12-01T00:05:00.000Z');
      expect(text).toContain('  Recorded totals: totalFound=n/a, sent=50, failed=2');
      expect(text).not.toContain(EMAIL_VALUE);
      expectNoSensitiveOutput(text);
    });

    it('does not connect or echo the value when MONGODB_URI is not a MongoDB URI', async () => {
      vi.stubEnv('MONGODB_URI', `https://ops-user:${DB_PASSWORD}@db.internal`);
      vi.resetModules();
      await SCRIPTS['audit-monthly-reminder-deletions.ts']();
      await vi.waitFor(() => expect(process.exitCode).toBe(1));

      expect(connectDatabase).not.toHaveBeenCalled();
      expect(output()).toContain('No connection was attempted.');
      expectNoSensitiveOutput(output());
    });

    it('--month=YYYY-MM audits only the requested month', async () => {
      mockRuns({
        '2027-01': { ...NOVEMBER_RUN, startedAt: new Date('2027-01-01T00:05:00Z') },
      });
      models.appUser.countDocuments.mockResolvedValue(7);

      await runScript('audit-monthly-reminder-deletions.ts', ['--month=2027-01']);
      const text = output();

      expect(models.jobRun.findOne).toHaveBeenCalledOnce();
      expect(models.jobRun.findOne).toHaveBeenCalledWith({ job: 'monthlyReminder', monthKey: '2027-01' });
      expect(models.appUser.countDocuments).toHaveBeenCalledOnce();
      expect(models.appUser.countDocuments).toHaveBeenCalledWith(
        deletedRecipientFilter(new Date('2026-12-02T00:05:00.000Z'))
      );
      expect(text).toContain('2027-01: run status completed, started 2027-01-01T00:05:00.000Z');
      expect(text).toContain('inactive since before 2026-12-02T00:05:00.000Z): 7 (estimate)');
      expect(text).not.toContain('2026-11');
    });

    it('rejects a malformed --month value without connecting', async () => {
      await runExpectingEarlyExit(['--month=2027-13']);

      expect(connectDatabase).not.toHaveBeenCalled();
      expect(models.jobRun.findOne).not.toHaveBeenCalled();
      expect(output()).toContain('No connection was attempted.');
      expectNoSensitiveOutput(output());
    });
  });

  describe('report-reminder-runs', () => {
    // An early-start run: its startedAt precedes the default schedule's instant
    // (14th 09:00 UTC) for 2026-08. Carries an attempt counter and all totals.
    const EARLY_RUN = {
      monthKey: '2026-08',
      status: 'failed',
      startedAt: new Date('2026-08-01T00:05:00Z'),
      attempt: 2,
      totalFound: 10,
      sent: 8,
      failed: 2,
    };
    // An on-time run: startedAt is exactly the scheduled instant, so not early.
    // No attempt counter (defaults to 1) and no totals (printed as n/a).
    const ON_TIME_RUN = {
      monthKey: '2026-09',
      status: 'completed',
      startedAt: new Date('2026-09-14T09:00:00Z'),
      completedAt: new Date('2026-09-14T09:10:00Z'),
    };

    /** JobRun.find(...).sort(...).lean() resolves to the given runs in order. */
    function mockRuns(runs: Array<Record<string, unknown>>) {
      models.jobRun.find.mockReturnValue({
        sort: vi.fn().mockReturnValue({ lean: vi.fn().mockResolvedValue(runs) }),
      });
    }

    beforeEach(() => {
      // Drop implementations left by the other JobRun-using suites.
      models.jobRun.find.mockReset();
      models.jobRun.findOne.mockReset();
      mockRuns([EARLY_RUN, ON_TIME_RUN]);
    });

    it('connects to cervitechdb with automatic collection and index creation disabled', async () => {
      await runScript('report-reminder-runs.ts');

      expect(connectDatabase).toHaveBeenCalledOnce();
      expect(connectDatabase).toHaveBeenCalledWith(MONGODB_URI, {
        autoCreateCollectionsAndIndexes: false,
      });
      expect(output()).toContain('Target database: cervitechdb');
      expect(models.jobRun.find).toHaveBeenCalledWith({ job: 'monthlyReminder' });
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('prints each month run status, attempt counter and totals', async () => {
      await runScript('report-reminder-runs.ts');
      const text = output();

      expect(text).toContain('Recorded monthlyReminder runs: 2');
      expect(text).toContain(
        '2026-08: status failed, attempt 2, startedAt 2026-08-01T00:05:00.000Z, completedAt n/a'
      );
      expect(text).toContain('  Counters: totalFound=10, sent=8, failed=2');
      // Missing attempt defaults to 1; missing totals render as n/a.
      expect(text).toContain(
        '2026-09: status completed, attempt 1, startedAt 2026-09-14T09:00:00.000Z, completedAt 2026-09-14T09:10:00.000Z'
      );
      expect(text).toContain('  Counters: totalFound=n/a, sent=n/a, failed=n/a');
      expect(text).toMatch(
        /Report complete: listed 2 monthlyReminder run\(s\) in cervitechdb\. Only read queries were issued/
      );
      expectNoSensitiveOutput(text);
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('flags early-start only for a run whose startedAt precedes its scheduled instant', async () => {
      await runScript('report-reminder-runs.ts');
      const text = output();

      // 2026-08 started before the 14th 09:00 UTC instant → flagged.
      expect(text).toContain(
        '  Scheduled instant: 2026-08-14T09:00:00.000Z — early-start (startedAt precedes the scheduled instant)'
      );
      // 2026-09 started exactly at the instant → not flagged.
      expect(text).toContain('  Scheduled instant: 2026-09-14T09:00:00.000Z');
      expect(text).not.toContain(
        '  Scheduled instant: 2026-09-14T09:00:00.000Z — early-start'
      );
      // Exactly one run is flagged.
      expect(text.match(/early-start/g)?.length ?? 0).toBe(1);
    });

    it('issues only read queries', async () => {
      await runScript('report-reminder-runs.ts');

      expect(models.jobRun.updateOne).not.toHaveBeenCalled();
      expect(models.jobRun.create).not.toHaveBeenCalled();
      expect(models.jobRun.findOneAndUpdate).not.toHaveBeenCalled();
    });

    it('does not connect or echo the value when MONGODB_URI is not a MongoDB URI', async () => {
      vi.stubEnv('MONGODB_URI', `https://ops-user:${DB_PASSWORD}@db.internal`);
      vi.resetModules();
      await SCRIPTS['report-reminder-runs.ts']();
      await vi.waitFor(() => expect(process.exitCode).toBe(1));

      expect(connectDatabase).not.toHaveBeenCalled();
      expect(models.jobRun.find).not.toHaveBeenCalled();
      expect(output()).toContain('No connection was attempted.');
      expectNoSensitiveOutput(output());
    });
  });

  // EMAIL-02: backfill AppUser.lastSeenAt from real activity before the reminder
  // starts measuring inactivity by it.
  describe('backfill-app-user-last-seen', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const ago = (days: number) => new Date(Date.now() - days * DAY);

    beforeEach(() => {
      models.appUser.aggregate.mockReset();
      models.appUser.bulkWrite.mockReset();
      models.neckAngleRecord.aggregate.mockReset();
      models.goal.aggregate.mockReset();

      models.appUser.aggregate.mockResolvedValue([
        // Daily user: login 200 days stale, but a neck-angle reading yesterday.
        { _id: 'u-daily', lastLoginDateTime: ago(200), dateRegistered: ago(300) },
        // Genuinely dormant: nothing newer than a 100-day-old login.
        { _id: 'u-dormant', lastLoginDateTime: ago(100), dateRegistered: ago(400) },
        // Legacy .NET account with no evidence of any kind.
        { _id: 'u-legacy' },
        // Already current: live traffic stamped it after the newest evidence.
        { _id: 'u-current', lastLoginDateTime: ago(50), lastSeenAt: ago(1) },
        // Only evidence is a goal set 2 days ago, plus the legacy embedded readings array.
        { _id: 'u-goal', embeddedLast: ago(90) },
      ]);
      models.neckAngleRecord.aggregate.mockResolvedValue([{ _id: 'u-daily', last: ago(1) }]);
      models.goal.aggregate.mockResolvedValue([{ _id: 'u-goal', last: ago(2) }]);
      models.appUser.bulkWrite.mockResolvedValue({ matchedCount: 3, modifiedCount: 3 });
    });

    const updateFor = (id: string) => {
      const ops = models.appUser.bulkWrite.mock.calls.flatMap(([batch]) => batch as any[]);
      return ops.find((op) => op.updateOne.filter._id === id)?.updateOne.update;
    };

    it('dry run: inspection connection, accurate counts, no writes', async () => {
      await runScript('backfill-app-user-last-seen.ts');
      const text = output();

      expect(connectDatabase).toHaveBeenCalledWith(MONGODB_URI, { autoCreateCollectionsAndIndexes: false });
      expect(text).toContain('Target database: cervitechdb');
      expect(text).toContain('Mode: DRY RUN');
      expect(text).toContain('AppUser records total: 5');
      expect(text).toContain('lastSeenAt to set or raise: 3'); // daily, dormant, goal
      expect(text).toContain('lastSeenAt already current: 1'); // current
      expect(text).toContain('No activity evidence (left unset; not emailed): 1'); // legacy
      expect(text).toContain('Inactive 30+ days by activity after backfill: 1'); // dormant
      // daily (stale login, fresh reading) and goal (no login, recent goal) are no longer mailed.
      expect(text).toContain('Stale or missing login but active in the last 30 days (no longer emailed): 3');
      expect(models.appUser.bulkWrite).not.toHaveBeenCalled();
      expectNoSensitiveOutput(text);
      expect(text).not.toMatch(/u-daily|u-dormant|u-legacy|u-current|u-goal/);
    });

    it('--apply writes $max lastSeenAt from the newest evidence, and nothing else', async () => {
      await runScript('backfill-app-user-last-seen.ts', ['--apply']);

      expect(connectDatabase).toHaveBeenCalledWith(MONGODB_URI, { autoCreateCollectionsAndIndexes: true });
      expect(models.appUser.bulkWrite).toHaveBeenCalledOnce();
      expect(models.appUser.bulkWrite.mock.calls[0][1]).toEqual({ ordered: false });

      const daily = updateFor('u-daily');
      expect(Object.keys(daily)).toEqual(['$max']);
      expect(Object.keys(daily.$max)).toEqual(['lastSeenAt']);
      // The reading (1 day ago), not the 200-day-old login.
      expect(Date.now() - daily.$max.lastSeenAt.getTime()).toBeLessThan(2 * DAY);
      // Goal set 2 days ago beats the 90-day-old embedded readings.
      expect(Date.now() - updateFor('u-goal').$max.lastSeenAt.getTime()).toBeLessThan(3 * DAY);
      // No write for the already-current or the evidence-free account.
      expect(updateFor('u-current')).toBeUndefined();
      expect(updateFor('u-legacy')).toBeUndefined();
      expect(output()).toContain('Matched 3, modified 3.');
      expect(models.appUser.updateMany).not.toHaveBeenCalled();
    });

    it('reports nothing to do and writes nothing when every account is current', async () => {
      models.appUser.aggregate.mockResolvedValue([{ _id: 'u-current', lastLoginDateTime: ago(50), lastSeenAt: ago(1) }]);
      models.neckAngleRecord.aggregate.mockResolvedValue([]);
      models.goal.aggregate.mockResolvedValue([]);

      await runScript('backfill-app-user-last-seen.ts', ['--apply']);

      expect(output()).toContain('Nothing to backfill.');
      expect(models.appUser.bulkWrite).not.toHaveBeenCalled();
    });

    it('does not connect or echo the value when MONGODB_URI is not a MongoDB URI', async () => {
      vi.stubEnv('MONGODB_URI', `https://ops-user:${DB_PASSWORD}@db.internal`);
      vi.resetModules();
      await SCRIPTS['backfill-app-user-last-seen.ts']();
      await vi.waitFor(() => expect(process.exitCode).toBe(1));

      expect(connectDatabase).not.toHaveBeenCalled();
      expect(models.appUser.aggregate).not.toHaveBeenCalled();
      expect(output()).toContain('No connection was attempted.');
      expectNoSensitiveOutput(output());
    });
  });

  // B17: trim and lowercase stored usernames and emails.
  describe('migrate-app-user-identities', () => {
    const CONFIRM = '--confirm-api-writes-stopped';
    const UNIQUE_INDEXES = [
      { name: '_id_', key: { _id: 1 } },
      { name: 'username_1', key: { username: 1 }, unique: true },
      { name: 'email_1', key: { email: 1 }, unique: true },
    ];
    const LEGACY_ROWS = [
      { _id: 'acct-legacy', username: 'Oldname1 ', email: ' Oldname@Example.com' },
      { _id: 'acct-deleted', username: 'gonename', email: 'Gone@Example.com', deleted: true },
      { _id: 'acct-clean', username: 'cleanname', email: 'clean@example.com' },
    ];
    const NORMALIZED_ROWS = [
      { _id: 'acct-legacy', username: 'oldname1', email: 'oldname@example.com' },
      { _id: 'acct-deleted', username: 'gonename', email: 'gone@example.com', deleted: true },
      { _id: 'acct-clean', username: 'cleanname', email: 'clean@example.com' },
    ];
    const COLLIDING_ROWS = [
      { _id: 'acct-a', username: 'Shared1 ', email: 'a@example.com' },
      { _id: 'acct-b', username: 'shared1', email: 'b@example.com' },
    ];
    const collection = models.appUser.collection;
    const scans = (...rowSets: object[][]) => {
      for (const rows of rowSets) {
        collection.find.mockReturnValueOnce({ toArray: () => Promise.resolve(rows) });
      }
    };

    function expectNoIdentityValues(text: string) {
      expectNoSensitiveOutput(text);
      expect(text.toLowerCase()).not.toMatch(/oldname|gonename|cleanname|shared1|example|acct-|e11000/);
    }

    /** For runs that stop before connecting (so never disconnect). */
    async function runExpectingEarlyExit(args: string[]) {
      const originalArgv = process.argv;
      process.argv = [originalArgv[0], 'migrate-app-user-identities.ts', ...args];
      try {
        vi.resetModules();
        await SCRIPTS['migrate-app-user-identities.ts']();
        await vi.waitFor(() => expect(process.exitCode).toBe(1));
      } finally {
        process.argv = originalArgv;
      }
    }

    beforeEach(() => {
      collection.find.mockReset();
      collection.updateOne.mockReset();
      collection.indexes.mockReset();
      collection.indexes.mockResolvedValue(UNIQUE_INDEXES);
      collection.updateOne.mockResolvedValue({ matchedCount: 1, modifiedCount: 1 });
    });

    it('dry run: inspection connection, counts-only report, no writes', async () => {
      scans(LEGACY_ROWS);

      await runScript('migrate-app-user-identities.ts');
      const text = output();

      expect(connectDatabase).toHaveBeenCalledWith(MONGODB_URI, { autoCreateCollectionsAndIndexes: false });
      expect(text).toContain('Target database: cervitechdb');
      expect(text).toContain('Mode: DRY RUN');
      expect(text).toContain('AppUser records scanned (deleted accounts included): 3 (deleted: 1)');
      expect(text).toContain('  needs trim and lowercase: 1');
      expect(text).toContain('Planned field updates: 3 (username: 1, email: 2)');
      expect(text).toContain('Dry run only.');
      expect(collection.find).toHaveBeenCalledWith(
        {},
        { projection: { _id: 1, username: 1, email: 1, deleted: 1 } }
      );
      expect(collection.updateOne).not.toHaveBeenCalled();
      expect(process.exitCode ?? 0).toBe(0);
      expectNoIdentityValues(text);
    });

    it('dry run with collisions reports them, exits nonzero and writes nothing', async () => {
      scans(COLLIDING_ROWS);

      await runScript('migrate-app-user-identities.ts');
      const text = output();

      expect(text).toContain('Apply would be refused.');
      expect(text).toContain('username collisions after normalization: 1 group(s), 2 account(s)');
      expect(process.exitCode).toBe(1);
      expect(collection.updateOne).not.toHaveBeenCalled();
      expectNoIdentityValues(text);
    });

    it('--apply without confirming the maintenance window does not connect', async () => {
      await runExpectingEarlyExit(['--apply']);

      expect(connectDatabase).not.toHaveBeenCalled();
      expect(collection.find).not.toHaveBeenCalled();
      expect(output()).toContain('--apply requires a maintenance window with API writes stopped.');
      expect(output()).toContain('No connection was attempted.');
    });

    it('--apply refuses to write while collisions remain', async () => {
      scans(COLLIDING_ROWS);

      await runScript('migrate-app-user-identities.ts', ['--apply', CONFIRM]);

      expect(output()).toContain('Apply refused. Nothing was written.');
      expect(collection.updateOne).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it('--apply refuses to write when a unique index is missing or not unique, and never touches indexes', async () => {
      scans(LEGACY_ROWS);
      collection.indexes.mockResolvedValue([
        { name: '_id_', key: { _id: 1 } },
        { name: 'username_1', key: { username: 1 } },
      ]);

      await runScript('migrate-app-user-identities.ts', ['--apply', CONFIRM]);
      const text = output();

      expect(text).toContain('username unique index: NOT UNIQUE');
      expect(text).toContain('email unique index: MISSING');
      expect(text).toContain('Apply refused. Nothing was written.');
      expect(collection.updateOne).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it('--apply writes conditional updates through the driver and passes the post-apply audit', async () => {
      scans(LEGACY_ROWS, NORMALIZED_ROWS);

      await runScript('migrate-app-user-identities.ts', ['--apply', CONFIRM]);
      const text = output();

      expect(connectDatabase).toHaveBeenCalledWith(MONGODB_URI, { autoCreateCollectionsAndIndexes: false });
      expect(collection.find).toHaveBeenCalledTimes(2);
      expect(collection.updateOne).toHaveBeenCalledTimes(3);
      expect(collection.updateOne).toHaveBeenCalledWith(
        { _id: 'acct-legacy', username: 'Oldname1 ' },
        { $set: { username: 'oldname1' } }
      );
      expect(collection.updateOne).toHaveBeenCalledWith(
        { _id: 'acct-deleted', email: 'Gone@Example.com' },
        { $set: { email: 'gone@example.com' } }
      );
      expect(text).toContain('Attempted 3, modified 3');
      expect(text).toContain('Post-apply audit: 0 field(s) still need normalization; 0 blocking issue(s).');
      expect(text).toContain('Migration complete.');
      expect(process.exitCode ?? 0).toBe(0);
      expectNoIdentityValues(text);
    });

    it('--apply exits nonzero when the post-apply audit finds residue', async () => {
      scans(LEGACY_ROWS, LEGACY_ROWS);

      await runScript('migrate-app-user-identities.ts', ['--apply', CONFIRM]);

      expect(output()).toContain('Post-apply audit: 3 field(s) still need normalization');
      expect(output()).toContain('Migration incomplete.');
      expect(process.exitCode).toBe(1);
    });

    it('--apply counts duplicate-key and concurrent-change failures without printing values', async () => {
      scans(LEGACY_ROWS, NORMALIZED_ROWS);
      collection.updateOne
        .mockRejectedValueOnce(
          Object.assign(new Error('E11000 duplicate key { username: "oldname1" }'), {
            code: 11000,
            keyValue: { username: 'oldname1' },
          })
        )
        .mockResolvedValueOnce({ matchedCount: 0, modifiedCount: 0 });

      await runScript('migrate-app-user-identities.ts', ['--apply', CONFIRM]);
      const text = output();

      expect(text).toContain(
        'Attempted 3, modified 1, changed since scan (skipped) 1, duplicate-key failures 1, other failures 0.'
      );
      expect(text).toContain('Migration incomplete.');
      expect(process.exitCode).toBe(1);
      expectNoIdentityValues(text);
    });

    it('stops when no AppUser rows are found (wrong environment) and writes nothing', async () => {
      scans([]);

      await runScript('migrate-app-user-identities.ts', ['--apply', CONFIRM]);

      expect(output()).toContain('No AppUser records were found in cervitechdb.');
      expect(collection.updateOne).not.toHaveBeenCalled();
      expect(process.exitCode).toBe(1);
    });

    it('does not connect or echo the value when MONGODB_URI is not a MongoDB URI', async () => {
      vi.stubEnv('MONGODB_URI', `https://ops-user:${DB_PASSWORD}@db.internal`);
      await runExpectingEarlyExit([]);

      expect(connectDatabase).not.toHaveBeenCalled();
      expect(output()).toContain('No connection was attempted.');
      expectNoSensitiveOutput(output());
    });
  });

  // NECK-01: read-only dry run of retry duplicates (same appUserId and
  // dateTimeRecorded to the millisecond). Deletes nothing.
  describe('audit-neck-angle-duplicates', () => {
    const USER_A = '64b7f0c2a1b2c3d4e5f60718';
    const USER_B = '64b7f0c2a1b2c3d4e5f60719';
    const AT = new Date('2026-12-08T13:00:00.554Z');
    const LATER = new Date('2026-12-09T08:30:00.001Z');
    // ObjectIds sort by creation time: ...a01 was inserted before ...a02.
    const ORIGINAL = '6755a1000000000000000a01';
    const RETRY = '6755a1100000000000000a02';

    const retryGroup = {
      _id: { appUserId: USER_A, dateTimeRecorded: AT },
      count: 2,
      // Stored order deliberately puts the retry first.
      records: [
        { _id: RETRY, counter: 8, angle: 35, craniumVertebralAngle: 55 },
        { _id: ORIGINAL, counter: 7, angle: 35, craniumVertebralAngle: 55 },
      ],
    };
    const conflictingGroup = {
      _id: { appUserId: USER_B, dateTimeRecorded: LATER },
      count: 2,
      records: [
        { _id: '6755b1000000000000000b01', counter: 3, angle: 20, craniumVertebralAngle: 70, context: 'in-use' },
        { _id: '6755b1100000000000000b02', counter: 4, angle: 48, craniumVertebralAngle: 42, context: 'in-motion' },
      ],
    };

    beforeEach(() => {
      models.neckAngleRecord.aggregate.mockReset();
      models.appUser.aggregate.mockReset();
      models.appUser.updateMany.mockReset();
      models.appUser.bulkWrite.mockReset();
      models.neckAngleRecord.aggregate.mockResolvedValue([retryGroup, conflictingGroup]);
      models.appUser.aggregate.mockResolvedValue([
        { appUserId: USER_A, dateTimeRecorded: AT, recordId: RETRY },
        { appUserId: USER_A, dateTimeRecorded: AT, recordId: ORIGINAL },
        { appUserId: USER_B, dateTimeRecorded: LATER, recordId: '6755b1000000000000000b01' },
      ]);
    });

    it('connects to cervitechdb with automatic collection and index creation disabled', async () => {
      await runScript('audit-neck-angle-duplicates.ts');

      expect(connectDatabase).toHaveBeenCalledOnce();
      expect(connectDatabase).toHaveBeenCalledWith(MONGODB_URI, { autoCreateCollectionsAndIndexes: false });
      expect(output()).toContain('Target database: cervitechdb');
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('groups by appUserId and exact dateTimeRecorded, keeping groups of two or more', async () => {
      await runScript('audit-neck-angle-duplicates.ts');

      const [pipeline] = models.neckAngleRecord.aggregate.mock.calls[0] as [any[]];
      expect(pipeline[0].$group._id).toEqual({ appUserId: '$appUserId', dateTimeRecorded: '$dateTimeRecorded' });
      expect(pipeline[1]).toEqual({ $match: { count: { $gt: 1 } } });
    });

    it('lists each group with record IDs, the record to keep and the embedded copies', async () => {
      await runScript('audit-neck-angle-duplicates.ts');
      const text = output();

      expect(text).toContain(
        'Duplicate groups: 2; records a cleanup would remove: 2; users affected: 2; groups needing manual review: 1'
      );
      expect(text).toContain(
        `Group 1: appUserId ${USER_A}, dateTimeRecorded 2026-12-08T13:00:00.554Z, 2 records, retry duplicate`
      );
      // The earliest-inserted record is kept, whatever order the database returned.
      const keep = text.indexOf(`keep   _id=${ORIGINAL} counter=7`);
      const remove = text.indexOf(`remove _id=${RETRY} counter=8`);
      expect(keep).toBeGreaterThan(-1);
      expect(remove).toBeGreaterThan(keep);
      expect(text).toContain('clientRecordId=<none> context=<none>');
      expect(text).toContain(`Embedded AppUser copies at this timestamp: 2 [${RETRY}, ${ORIGINAL}]`);
      expect(text).toContain(
        `Group 2: appUserId ${USER_B}, dateTimeRecorded 2026-12-09T08:30:00.001Z, 2 records, MANUAL REVIEW (angles differ)`
      );
      expect(text).toContain('Retention rule: keep the earliest-inserted record');
      expect(text).toContain('Audit complete: only read queries were issued; nothing was changed.');
      expectNoSensitiveOutput(text);
    });

    it('looks up embedded copies only for the listed users and timestamps', async () => {
      await runScript('audit-neck-angle-duplicates.ts');

      const [pipeline] = models.appUser.aggregate.mock.calls[0] as [any[]];
      expect(pipeline[0].$match._id.$in.map(String)).toEqual([USER_A, USER_B]);
      expect(pipeline[2]).toEqual({ $match: { 'neckAngleRecords.dateTimeRecorded': { $in: [AT, LATER] } } });
    });

    it('issues only read queries', async () => {
      await runScript('audit-neck-angle-duplicates.ts');

      expect(models.appUser.updateMany).not.toHaveBeenCalled();
      expect(models.appUser.bulkWrite).not.toHaveBeenCalled();
      expect(Object.keys(models.neckAngleRecord)).toEqual(['aggregate']);
    });

    it('reports no duplicates and skips the embedded lookup when there are none', async () => {
      models.neckAngleRecord.aggregate.mockResolvedValue([]);

      await runScript('audit-neck-angle-duplicates.ts');

      expect(output()).toContain('Duplicate groups: 0;');
      expect(output()).toContain('Audit complete: no duplicates found.');
      expect(models.appUser.aggregate).not.toHaveBeenCalled();
    });

    it('limits detail with --limit while still counting every group', async () => {
      await runScript('audit-neck-angle-duplicates.ts', ['--limit=1']);
      const text = output();

      expect(text).toContain('Duplicate groups: 2;');
      expect(text).toContain('Group 1:');
      expect(text).not.toContain('Group 2:');
      expect(text).toContain('Detail shown for 1 of 2 groups; pass --limit=N to see more.');
    });

    it('withholds stored values outside a plain character set', async () => {
      models.neckAngleRecord.aggregate.mockResolvedValue([
        {
          ...retryGroup,
          records: [
            { ...retryGroup.records[0], clientRecordId: ESCAPE_SEQUENCE_VALUE },
            { ...retryGroup.records[1], clientRecordId: EMAIL_VALUE, context: { $gt: '' } },
          ],
        },
      ]);

      await runScript('audit-neck-angle-duplicates.ts');
      const text = output();

      expect(text).toContain(`clientRecordId=<withheld ${ESCAPE_SEQUENCE_VALUE.length}-character value>`);
      expect(text).toContain(`clientRecordId=<withheld ${EMAIL_VALUE.length}-character value>`);
      expect(text).toContain('context=<withheld non-string value (object)>');
      expect(text).toContain('MANUAL REVIEW (different clientRecordIds)');
      expectNoSensitiveOutput(text);
    });

    it('rejects a malformed --limit without connecting', async () => {
      const originalArgv = process.argv;
      process.argv = [originalArgv[0], 'audit-neck-angle-duplicates.ts', '--limit=0'];
      try {
        vi.resetModules();
        await SCRIPTS['audit-neck-angle-duplicates.ts']();
        await vi.waitFor(() => expect(process.exitCode).toBe(1));
      } finally {
        process.argv = originalArgv;
      }

      expect(connectDatabase).not.toHaveBeenCalled();
      expect(output()).toContain('No connection was attempted.');
    });

    it('does not connect or echo the value when MONGODB_URI is not a MongoDB URI', async () => {
      vi.stubEnv('MONGODB_URI', `https://ops-user:${DB_PASSWORD}@db.internal`);
      vi.resetModules();
      await SCRIPTS['audit-neck-angle-duplicates.ts']();
      await vi.waitFor(() => expect(process.exitCode).toBe(1));

      expect(connectDatabase).not.toHaveBeenCalled();
      expect(models.neckAngleRecord.aggregate).not.toHaveBeenCalled();
      expect(output()).toContain('No connection was attempted.');
      expectNoSensitiveOutput(output());
    });
  });

  // PUSH-01: read-only report of push tokens stored on more than one account.
  // Never prints a token and changes nothing.
  describe('audit-duplicate-push-tokens', () => {
    const LEAKED_TOKEN = 'ExponentPushToken[must-not-print]';
    const OWNER_NEW = '64b7f0c2a1b2c3d4e5f60801';
    const OWNER_OLD = '64b7f0c2a1b2c3d4e5f60802';
    const OWNER_DELETED = '64b7f0c2a1b2c3d4e5f60803';
    // Delivered: no holder opted out. Two goal-report holders (OWNER_OLD, and
    // OWNER_NEW whose unset allowPushNotifications defaults to true); one
    // posture-wake holder (OWNER_NEW needs a stored true for wakes).
    const sharedDevice = {
      // A real result has no _id (the pipeline projects it away); this one
      // carries a token to prove the script would not print it regardless.
      _id: LEAKED_TOKEN,
      count: 3,
      expoToken: true,
      accounts: [
        { userId: OWNER_OLD, deleted: false, allowPushNotifications: true, isGoalOn: true, postureMonitoringEnabled: true, timezone: 'Africa/Lagos', lastLoginDateTime: new Date('2026-10-01T09:00:00Z') },
        { userId: OWNER_DELETED, deleted: true, allowPushNotifications: true, isGoalOn: true, lastLoginDateTime: new Date('2026-06-01T09:00:00Z') },
        { userId: OWNER_NEW, isGoalOn: true, postureMonitoringEnabled: true, timezone: 'Africa/Lagos', lastLoginDateTime: new Date('2026-12-01T09:00:00Z') },
      ],
      latestGoals: [
        { _id: OWNER_OLD, frequency: 'DAILY' },
        { _id: OWNER_DELETED, frequency: 'DAILY' },
        { _id: OWNER_NEW, frequency: 'WEEKLY' },
      ],
    };
    // Suppressed: two goal-report holders, but a third holder opted out.
    const optedOutDevice = {
      count: 3,
      expoToken: true,
      accounts: [
        { userId: '64b7f0c2a1b2c3d4e5f60806', allowPushNotifications: true, isGoalOn: true },
        { userId: '64b7f0c2a1b2c3d4e5f60807', allowPushNotifications: true, isGoalOn: true },
        { userId: '64b7f0c2a1b2c3d4e5f60808', allowPushNotifications: false, isGoalOn: false },
      ],
      latestGoals: [
        { _id: '64b7f0c2a1b2c3d4e5f60806', frequency: 'DAILY' },
        { _id: '64b7f0c2a1b2c3d4e5f60807', frequency: 'DAILY' },
      ],
    };
    const legacyToken = {
      count: 2,
      expoToken: false,
      accounts: [
        { userId: '64b7f0c2a1b2c3d4e5f60804', allowPushNotifications: null },
        { userId: '64b7f0c2a1b2c3d4e5f60805', allowPushNotifications: true },
      ],
      latestGoals: [],
    };

    beforeEach(() => {
      models.appUser.aggregate.mockReset().mockResolvedValue([sharedDevice, optedOutDevice, legacyToken]);
      models.appUser.countDocuments.mockReset().mockResolvedValue(40);
      models.appUser.updateMany.mockReset();
      models.appUser.bulkWrite.mockReset();
    });

    it('connects to cervitechdb with automatic collection and index creation disabled', async () => {
      await runScript('audit-duplicate-push-tokens.ts');

      expect(connectDatabase).toHaveBeenCalledWith(MONGODB_URI, { autoCreateCollectionsAndIndexes: false });
      expect(output()).toContain('Target database: cervitechdb');
      expect(process.exitCode ?? 0).toBe(0);
    });

    it('groups by token inside MongoDB and projects the token away', async () => {
      await runScript('audit-duplicate-push-tokens.ts');

      expect(models.appUser.countDocuments).toHaveBeenCalledWith({ fcmToken: { $type: 'string', $nin: [''] } });
      const [pipeline] = models.appUser.aggregate.mock.calls[0] as [any[]];
      expect(pipeline[0]).toEqual({ $match: { fcmToken: { $type: 'string', $nin: [''] } } });
      expect(pipeline[1].$group._id).toBe('$fcmToken');
      expect(pipeline[2]).toEqual({ $match: { count: { $gt: 1 } } });
      expect(pipeline[3].$lookup).toMatchObject({ from: 'goals', localField: 'accounts.userId', foreignField: 'appUserId' });
      const last = pipeline[pipeline.length - 1];
      expect(last.$project._id).toBe(0);
      expect(JSON.stringify(last.$project.accounts)).not.toContain('fcmToken');
      expect(JSON.stringify(pipeline[1].$group.accounts)).not.toContain('fcmToken');
      expect(pipeline.some((stage) => '$out' in stage || '$merge' in stage)).toBe(false);
    });

    it('prints driver outcomes and separate goal-report and posture-wake counts, and never a token', async () => {
      await runScript('audit-duplicate-push-tokens.ts');
      const text = output();

      expect(text).toContain(
        'Accounts with a token: 40; shared tokens: 3; accounts on shared tokens: 8; extra assignments: 5; largest group: 3'
      );
      expect(text).toContain(
        'Driver outcome for shared tokens: delivered 1; suppressed by an opted-out holder 1; not Expo tokens 1; ' +
          'held by a deleted account: 1'
      );
      expect(text).toContain(
        'Goal-report duplicates: 1 delivered shared tokens with 2+ goal-report holders ' +
          '(extra reports per concluded cycle: 1); 1 more would duplicate but are suppressed by an opt-out'
      );
      expect(text).toContain(
        'Posture-wake duplicates: 0 delivered shared tokens with 2+ wake-eligible holders ' +
          '(extra wake requests per shared daytime hour: 0)'
      );
      expect(text).toContain(
        'Shared token 1: 3 accounts, driver sends to it; goal-report holders 2, posture-wake holders 1 (most recent login first)'
      );
      expect(text).toContain(
        'Shared token 2: 3 accounts, driver skips it (a holder stored allowPushNotifications false); ' +
          'goal-report holders 2, posture-wake holders 0'
      );
      expect(text).toContain('Shared token 3: 2 accounts, driver never sends to it (not an Expo token)');
    });

    it('lists holders most recent login first with stored values and per-producer eligibility', async () => {
      await runScript('audit-duplicate-push-tokens.ts');
      const text = output();

      const newest = text.indexOf(`userId=${OWNER_NEW}`);
      const older = text.indexOf(`userId=${OWNER_OLD}`);
      const deleted = text.indexOf(`userId=${OWNER_DELETED} deleted=yes`);
      expect(newest).toBeGreaterThan(-1);
      expect(older).toBeGreaterThan(newest);
      expect(deleted).toBeGreaterThan(older);
      // Unset allowPushNotifications: goal reports use the schema default, wakes do not.
      expect(text).toContain(
        `userId=${OWNER_NEW} deleted=unset allowPush=unset goalOn=yes latestGoal=WEEKLY monitoring=yes ` +
          'lastLogin=2026-12-01T09:00:00.000Z goalReport=yes postureWake=no'
      );
      expect(text).toContain(`userId=${OWNER_OLD} deleted=no allowPush=yes goalOn=yes latestGoal=DAILY`);
      expect(text).toContain('goalReport=yes postureWake=yes');
      expect(text).toContain(`userId=${OWNER_DELETED} deleted=yes`);
      expect(text).toContain('allowPush=null goalOn=unset latestGoal=none');
      expect(text).toContain('monitoring=unset');
      expect(text).toContain('No token was changed.');
      expect(text).toContain('Report complete: only read queries were issued; nothing was changed.');
      expect(text).not.toContain('must-not-print');
      expect(text).not.toContain('ExponentPushToken');
      expectNoSensitiveOutput(text);
    });

    it('issues only read queries', async () => {
      await runScript('audit-duplicate-push-tokens.ts');

      expect(models.appUser.updateMany).not.toHaveBeenCalled();
      expect(models.appUser.bulkWrite).not.toHaveBeenCalled();
    });

    it('reports when no token is shared', async () => {
      models.appUser.aggregate.mockResolvedValue([]);

      await runScript('audit-duplicate-push-tokens.ts');

      expect(output()).toContain('shared tokens: 0;');
      expect(output()).toContain('Report complete: no shared tokens found.');
    });

    it('limits detail with --limit while still counting every shared token', async () => {
      await runScript('audit-duplicate-push-tokens.ts', ['--limit=1']);
      const text = output();

      expect(text).toContain('shared tokens: 3;');
      expect(text).toContain('Goal-report duplicates: 1 ');
      expect(text).toContain('Shared token 1:');
      expect(text).not.toContain('Shared token 2:');
      expect(text).toContain('Detail shown for 1 of 3 shared tokens; pass --limit=N to see more.');
    });

    it('rejects a malformed --limit without connecting', async () => {
      const originalArgv = process.argv;
      process.argv = [originalArgv[0], 'audit-duplicate-push-tokens.ts', '--limit=abc'];
      try {
        vi.resetModules();
        await SCRIPTS['audit-duplicate-push-tokens.ts']();
        await vi.waitFor(() => expect(process.exitCode).toBe(1));
      } finally {
        process.argv = originalArgv;
      }

      expect(connectDatabase).not.toHaveBeenCalled();
      expect(output()).toContain('No connection was attempted.');
    });

    it('does not connect or echo the value when MONGODB_URI is not a MongoDB URI', async () => {
      vi.stubEnv('MONGODB_URI', `https://ops-user:${DB_PASSWORD}@db.internal`);
      vi.resetModules();
      await SCRIPTS['audit-duplicate-push-tokens.ts']();
      await vi.waitFor(() => expect(process.exitCode).toBe(1));

      expect(connectDatabase).not.toHaveBeenCalled();
      expect(models.appUser.aggregate).not.toHaveBeenCalled();
      expectNoSensitiveOutput(output());
    });
  });
});
