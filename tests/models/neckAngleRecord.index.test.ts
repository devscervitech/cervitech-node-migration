import { describe, expect, it } from 'vitest';
import AppUser from '../../src/models/AppUser';
import {
  CLIENT_RECORD_ID_INDEX,
  CLIENT_RECORD_ID_INDEX_NAME,
  NECK_ANGLE_CONTEXTS,
  NeckAngleRecordModel,
} from '../../src/models/NeckAngleRecord';

// Schema-level checks; no database. The real-MongoDB behaviour of the index is
// covered by tests/integration/neckAngleIdempotency.mongo.test.ts.

const baseFields = {
  appUserId: 'u1',
  angle: 35,
  craniumVertebralAngle: 55,
  dateTimeRecorded: new Date('2026-12-08T13:00:00.554Z'),
  counter: 1,
};

describe('NeckAngleRecord idempotency index (NECK-01)', () => {
  it('declares one named, unique, partial (appUserId, clientRecordId) index on neckanglerecords', () => {
    const indexes = NeckAngleRecordModel.schema.indexes();
    const index = indexes.find(([, options]) => options?.name === CLIENT_RECORD_ID_INDEX_NAME);

    expect(index).toBeDefined();
    const [keys, options] = index!;
    expect(keys).toEqual({ appUserId: 1, clientRecordId: 1 });
    expect(Object.keys(keys)).toEqual(['appUserId', 'clientRecordId']);
    expect(options).toMatchObject({
      name: 'appUserId_clientRecordId_unique',
      unique: true,
      partialFilterExpression: { clientRecordId: { $type: 'string' } },
    });
    expect(options).not.toHaveProperty('sparse');
    expect(CLIENT_RECORD_ID_INDEX.options.partialFilterExpression).toEqual({ clientRecordId: { $type: 'string' } });
  });

  it('builds the index on the neckanglerecords collection', () => {
    expect(NeckAngleRecordModel.collection.collectionName).toBe('neckanglerecords');
  });

  it('does not put the index on AppUser, which embeds the same record schema', () => {
    const appUserIndexKeys = AppUser.schema.indexes().flatMap(([keys]) => Object.keys(keys));

    expect(appUserIndexKeys.some((key) => key.includes('clientRecordId'))).toBe(false);
    expect(appUserIndexKeys.some((key) => key.startsWith('neckAngleRecords.'))).toBe(false);
  });

  it('keeps clientRecordId and context on the embedded AppUser copy', () => {
    expect(AppUser.schema.path('neckAngleRecords.clientRecordId')).toBeDefined();
    expect(AppUser.schema.path('neckAngleRecords.context')).toBeDefined();
  });
});

describe('NeckAngleRecord new fields', () => {
  it('stores clientRecordId exactly as given', () => {
    const record = new NeckAngleRecordModel({ ...baseFields, clientRecordId: '  Mixed-Case ü  ' });
    expect(record.clientRecordId).toBe('  Mixed-Case ü  ');
  });

  it('leaves clientRecordId and context absent when not given (no defaults)', () => {
    const record = new NeckAngleRecordModel(baseFields);

    expect(record.validateSync()).toBeUndefined();
    expect(record.clientRecordId).toBeUndefined();
    expect(record.context).toBeUndefined();
    expect(record.toObject()).not.toHaveProperty('clientRecordId');
    expect(record.toObject()).not.toHaveProperty('context');
  });

  it.each(NECK_ANGLE_CONTEXTS)('accepts context %s', (context) => {
    expect(new NeckAngleRecordModel({ ...baseFields, context }).validateSync()).toBeUndefined();
  });

  it('rejects a context outside the allowed set', () => {
    const error = new NeckAngleRecordModel({ ...baseFields, context: 'walking' }).validateSync();
    expect(error?.errors.context).toBeDefined();
  });

  it('lists exactly the six contexts the app sends', () => {
    expect([...NECK_ANGLE_CONTEXTS]).toEqual(['in-use', 'in-motion', 'static', 'flat', 'upside-down', 'unknown']);
  });
});
