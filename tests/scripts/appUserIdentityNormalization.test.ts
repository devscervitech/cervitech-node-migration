import { describe, expect, it, vi } from 'vitest';
import AppUser from '../../src/models/AppUser';
import {
  IdentityCollection,
  IdentityRow,
  applyIdentityChanges,
  assessIdentityIndexes,
  buildIdentityPlan,
  formatIdentityReport,
  indexBlockers,
  isValidNormalizedUsername,
  normalizeIdentityValue,
  planBlockers,
  readIndexes,
} from '../../scripts/lib/appUserIdentityNormalization';

const OK_INDEXES = [
  { name: '_id_', key: { _id: 1 } },
  { name: 'username_1', key: { username: 1 }, unique: true },
  { name: 'email_1', key: { email: 1 }, unique: true },
];

const row = (id: string, username: unknown, email: unknown, deleted = false): IdentityRow => ({
  _id: id,
  username,
  email,
  deleted,
});

describe('normalizeIdentityValue', () => {
  it('matches the AppUser model setters (JavaScript trim then lowercase)', () => {
    expect(normalizeIdentityValue('  Peter123\t')).toBe('peter123');
    const doc = new AppUser({ username: '  Peter123\t', email: ' A@B.COM ' });
    expect(doc.username).toBe(normalizeIdentityValue('  Peter123\t'));
    expect(doc.email).toBe(normalizeIdentityValue(' A@B.COM '));
  });

  it('documents why the migration avoids Mongoose filters: setters rewrite legacy values', () => {
    const query = AppUser.find({ username: 'Legacy123 ' });
    query.cast(AppUser);
    expect(query.getFilter()).toEqual({ username: 'legacy123' });
  });
});

describe('isValidNormalizedUsername', () => {
  it('applies the signup rule: 3-50 letters and digits', () => {
    expect(isValidNormalizedUsername('ada123')).toBe(true);
    expect(isValidNormalizedUsername('ab')).toBe(false);
    expect(isValidNormalizedUsername('john.doe')).toBe(false);
    expect(isValidNormalizedUsername('two words')).toBe(false);
    expect(isValidNormalizedUsername('a'.repeat(51))).toBe(false);
  });
});

describe('buildIdentityPlan', () => {
  it('categorizes values and plans one conditional change per unnormalized field', () => {
    const plan = buildIdentityPlan([
      row('1', 'clean1', 'clean1@example.com'),
      row('2', 'trailing ', 'x2@example.com'),
      row('3', 'UPPER3', 'X3@EXAMPLE.COM'),
      row('4', ' Both4 ', ' Mixed4@Example.com '),
    ]);

    expect(plan.total).toBe(4);
    expect(plan.fields.username).toMatchObject({
      alreadyNormalized: 1,
      needsTrimOnly: 1,
      needsLowercaseOnly: 1,
      needsTrimAndLowercase: 1,
      collisionGroups: 0,
    });
    expect(plan.fields.email).toMatchObject({
      alreadyNormalized: 2,
      needsLowercaseOnly: 1,
      needsTrimAndLowercase: 1,
    });
    expect(plan.changes).toEqual([
      { id: '2', field: 'username', from: 'trailing ', to: 'trailing' },
      { id: '3', field: 'username', from: 'UPPER3', to: 'upper3' },
      { id: '3', field: 'email', from: 'X3@EXAMPLE.COM', to: 'x3@example.com' },
      { id: '4', field: 'username', from: ' Both4 ', to: 'both4' },
      { id: '4', field: 'email', from: ' Mixed4@Example.com ', to: 'mixed4@example.com' },
    ]);
    expect(planBlockers(plan)).toEqual([]);
  });

  it('includes deleted accounts in the scan, the changes and the collision check', () => {
    const plan = buildIdentityPlan([
      row('1', 'Gone1 ', 'gone@example.com', true),
      row('2', 'gone1', 'live@example.com'),
    ]);

    expect(plan.deleted).toBe(1);
    expect(plan.changes.some((c) => c.id === '1')).toBe(true);
    expect(plan.fields.username).toMatchObject({ collisionGroups: 1, accountsInCollisions: 2 });
  });

  it.each([
    ['case only', 'Peter', 'peter'],
    ['whitespace only', 'peter ', 'peter'],
    ['case and whitespace', ' PETER', 'peter '],
    ['exact duplicates (no unique index)', 'peter', 'peter'],
  ])('detects a username collision: %s', (_label, a, b) => {
    const plan = buildIdentityPlan([row('1', a, 'a@example.com'), row('2', b, 'b@example.com')]);

    expect(plan.fields.username.collisionGroups).toBe(1);
    expect(plan.fields.username.accountsInCollisions).toBe(2);
    expect(planBlockers(plan)).toContain(
      'username collisions after normalization: 1 group(s), 2 account(s)'
    );
  });

  it('detects email collisions and counts every account in each group', () => {
    const plan = buildIdentityPlan([
      row('1', 'aaa1', 'Same@Example.com'),
      row('2', 'aaa2', 'same@example.com '),
      row('3', 'aaa3', 'SAME@example.com'),
      row('4', 'aaa4', 'other@example.com'),
    ]);

    expect(plan.fields.email).toMatchObject({ collisionGroups: 1, accountsInCollisions: 3 });
    expect(planBlockers(plan)).toEqual([
      'email collisions after normalization: 1 group(s), 3 account(s)',
    ]);
  });

  it('counts missing, non-string, empty and invalid values as blockers without planning them', () => {
    const plan = buildIdentityPlan([
      row('1', undefined, null),
      row('2', 42, { $gt: '' }),
      row('3', '   ', ' '),
      row('4', 'John.Doe ', 'ok4@example.com'),
    ]);

    expect(plan.fields.username).toMatchObject({
      missing: 1,
      nonString: 1,
      emptyAfterTrim: 1,
      invalidAfterNormalization: 1,
    });
    expect(plan.fields.email).toMatchObject({ missing: 1, nonString: 1, emptyAfterTrim: 1 });
    expect(plan.changes.map((c) => c.id)).toEqual(['4']);
    expect(planBlockers(plan)).toEqual([
      'username missing: 1 account(s)',
      'username not a string: 1 account(s)',
      'username empty after trimming: 1 account(s)',
      'username invalid after normalization: 1 account(s)',
      'email missing: 1 account(s)',
      'email not a string: 1 account(s)',
      'email empty after trimming: 1 account(s)',
    ]);
  });

  it('flags a username equal to a different account email, but not the same account', () => {
    const plan = buildIdentityPlan([
      row('1', 'Shared@Example.com', 'one@example.com'),
      row('2', 'user2', 'shared@example.com'),
      row('3', 'self@example.com', 'Self@Example.com'),
    ]);

    expect(plan.usernamesMatchingAnotherAccountsEmail).toBe(1);
    expect(planBlockers(plan)).toContain("usernames equal to another account's email: 1 account(s)");
  });
});

describe('assessIdentityIndexes', () => {
  it('accepts plain unique ascending indexes, including an explicit simple collation', () => {
    const assessment = assessIdentityIndexes([
      { key: { username: 1 }, unique: true },
      { key: { email: 1 }, unique: true, collation: { locale: 'simple' } },
    ]);
    expect(assessment.username.status).toBe('ok');
    expect(assessment.email.status).toBe('ok');
    expect(indexBlockers(assessment)).toEqual([]);
  });

  it('reports missing, non-unique and non-standard indexes for operator review', () => {
    expect(assessIdentityIndexes([{ key: { email: 1 }, unique: true }]).username.status).toBe('missing');
    expect(assessIdentityIndexes([{ key: { username: 1 } }]).username.status).toBe('not-unique');
    expect(
      assessIdentityIndexes([{ key: { username: 1 }, unique: true, partialFilterExpression: { deleted: false } }])
        .username.status
    ).toBe('non-standard');
    expect(
      assessIdentityIndexes([{ key: { username: 1 }, unique: true, collation: { locale: 'en' } }]).username.status
    ).toBe('non-standard');
    expect(assessIdentityIndexes([{ key: { username: 1 }, unique: true, sparse: true }]).username.status).toBe(
      'non-standard'
    );
    expect(assessIdentityIndexes([{ key: { username: -1 }, unique: true }]).username.status).toBe('missing');

    expect(indexBlockers(assessIdentityIndexes([]))).toEqual([
      'username unique index: MISSING (no index on this field alone)',
      'email unique index: MISSING (no index on this field alone)',
    ]);
  });

  it('counts other indexes that include the field without treating them as the unique index', () => {
    const assessment = assessIdentityIndexes([...OK_INDEXES, { key: { username: 1, deleted: 1 } }]);
    expect(assessment.username).toEqual({ status: 'ok', otherIndexesOnField: 1 });
  });
});

describe('readIndexes', () => {
  it('treats a collection that does not exist as having no indexes', async () => {
    const collection = {
      indexes: vi.fn().mockRejectedValue(Object.assign(new Error('ns not found'), { code: 26 })),
    } as unknown as IdentityCollection;
    await expect(readIndexes(collection)).resolves.toEqual([]);
  });

  it('rethrows any other error', async () => {
    const collection = {
      indexes: vi.fn().mockRejectedValue(Object.assign(new Error('auth'), { code: 13 })),
    } as unknown as IdentityCollection;
    await expect(readIndexes(collection)).rejects.toThrow('auth');
  });
});

describe('formatIdentityReport', () => {
  it('prints counts only: no usernames, emails or account ids', () => {
    const rows = [
      row('64f000000000000000000001', 'SecretName ', 'Secret.Person@Example.com'),
      row('64f000000000000000000002', 'secretname', 'other.secret@example.com'),
      row('64f000000000000000000003', 'Hidden.User', ' hidden@example.com'),
    ];
    const plan = buildIdentityPlan(rows);
    const text = [
      ...formatIdentityReport(plan, assessIdentityIndexes(OK_INDEXES)),
      ...planBlockers(plan),
      ...indexBlockers(assessIdentityIndexes([])),
    ].join('\n');

    expect(text).toContain('collision groups after normalization: 1 (accounts involved: 2)');
    for (const secret of ['secretname', 'hidden', 'example.com', '64f0000000', '@']) {
      expect(text.toLowerCase()).not.toContain(secret.toLowerCase());
    }
  });
});

describe('applyIdentityChanges', () => {
  const changes = [
    { id: 'id-1', field: 'username' as const, from: 'Legacy1 ', to: 'legacy1' },
    { id: 'id-2', field: 'email' as const, from: 'X@Example.com', to: 'x@example.com' },
    { id: 'id-3', field: 'username' as const, from: 'Dup3', to: 'dup3' },
    { id: 'id-4', field: 'username' as const, from: 'Err4', to: 'err4' },
  ];

  it('writes only when _id and the exact old value still match, and counts every outcome', async () => {
    const updateOne = vi
      .fn()
      .mockResolvedValueOnce({ matchedCount: 1, modifiedCount: 1 })
      .mockResolvedValueOnce({ matchedCount: 0, modifiedCount: 0 })
      .mockRejectedValueOnce(
        Object.assign(new Error('E11000 duplicate key dup3'), { code: 11000, keyValue: { username: 'dup3' } })
      )
      .mockRejectedValueOnce(new Error('network'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const result = await applyIdentityChanges({ updateOne } as unknown as IdentityCollection, changes);

    expect(updateOne).toHaveBeenNthCalledWith(
      1,
      { _id: 'id-1', username: 'Legacy1 ' },
      { $set: { username: 'legacy1' } }
    );
    expect(updateOne).toHaveBeenNthCalledWith(
      2,
      { _id: 'id-2', email: 'X@Example.com' },
      { $set: { email: 'x@example.com' } }
    );
    expect(result).toEqual({
      attempted: 4,
      modified: 1,
      concurrentChanges: 1,
      duplicateKeyFailures: 1,
      otherFailures: 1,
    });
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    log.mockRestore();
    error.mockRestore();
  });
});
