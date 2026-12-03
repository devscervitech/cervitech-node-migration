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
  appUser: { countDocuments: vi.fn(), aggregate: vi.fn(), updateMany: vi.fn() },
}));

vi.mock('../../src/models/BackOfficeUser', () => ({ default: models.backofficeUser }));
vi.mock('../../src/models/BackofficeSecurityState', () => ({
  default: models.securityState,
  ACTIVE_BACKOFFICE_ADMIN_STATE_ID: 'active-backoffice-admins',
}));
vi.mock('../../src/models/AppUser', () => ({ default: models.appUser }));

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
};
const MONGODB_URI = `mongodb://ops-user:${DB_PASSWORD}@db.internal:27017/cervitech?authSource=admin`;

const DATABASE_CLIENTS = [
  'src/server.ts',
  'scripts/bootstrap-backoffice-admin.ts',
  'scripts/audit-backoffice-passwords.ts',
  'scripts/migrate-backoffice-access-levels.ts',
  'scripts/migrate-app-user-prompt.ts',
  'scripts/grant-premium.ts',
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
});
