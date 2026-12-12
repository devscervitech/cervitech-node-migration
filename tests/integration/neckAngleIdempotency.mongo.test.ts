import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mongoose from 'mongoose';

// NECK-01 against a real MongoDB: the unique partial index and concurrent
// retries. Runs only when TEST_MONGODB_URI points at a local server
// (localhost / 127.0.0.1 / ::1); otherwise every test is skipped. It creates a
// throwaway database with a random name and drops it afterwards. It never uses
// the application database.
//
//   TEST_MONGODB_URI=mongodb://127.0.0.1:27017 npx vitest run tests/integration

vi.mock('../../src/services/pushNotificationDriver', () => ({
  PushNotificationDriver: { sendPushNotification: vi.fn(async () => true) },
}));

import AppUser from '../../src/models/AppUser';
import { CLIENT_RECORD_ID_INDEX_NAME, NeckAngleRecordModel } from '../../src/models/NeckAngleRecord';
import { NeckAngleService, isClientRecordIdDuplicateError } from '../../src/services/appUserServices/neckAngle.service';

function localTestUri(): string | null {
  const uri = process.env.TEST_MONGODB_URI?.trim();
  if (!uri || !uri.startsWith('mongodb://')) return null;
  const hosts = uri.slice('mongodb://'.length).split('/')[0].split('@').pop() ?? '';
  const local = hosts
    .split(',')
    .every((host) => /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host));
  return local ? uri : null;
}

const uri = localTestUri();
const dbName = `cervitech_neck01_test_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

describe.skipIf(uri === null)('NECK-01 idempotency on a real MongoDB', () => {
  let userId: string;
  let otherUserId: string;

  beforeAll(async () => {
    await mongoose.connect(uri!, { dbName, autoIndex: false, serverSelectionTimeoutMS: 3000 });
    await NeckAngleRecordModel.createIndexes();
    await AppUser.createIndexes();
  });

  afterAll(async () => {
    if (mongoose.connection.readyState === 1 && mongoose.connection.db?.databaseName === dbName) {
      await mongoose.connection.dropDatabase();
    }
    await mongoose.disconnect();
  });

  beforeEach(async () => {
    await NeckAngleRecordModel.deleteMany({});
    await AppUser.deleteMany({});
    const make = (name: string) =>
      AppUser.create({
        firstName: name,
        lastName: 'Test',
        email: `${name}@example.test`,
        password: 'x',
        username: name,
        prompt: 1000, // no average-angle notification during these tests
      });
    userId = String((await make('neck01a'))._id);
    otherUserId = String((await make('neck01b'))._id);
  });

  const insert = (fields: Record<string, unknown>) =>
    NeckAngleRecordModel.collection.insertOne({
      appUserId: userId,
      angle: 35,
      craniumVertebralAngle: 55,
      dateTimeRecorded: new Date('2026-12-08T13:00:00.554Z'),
      counter: 1,
      ...fields,
    });

  it('builds the named unique partial index on neckanglerecords only', async () => {
    const indexes = await NeckAngleRecordModel.collection.indexes();
    const index = indexes.find((i) => i.name === CLIENT_RECORD_ID_INDEX_NAME);

    expect(index).toMatchObject({
      key: { appUserId: 1, clientRecordId: 1 },
      unique: true,
      partialFilterExpression: { clientRecordId: { $type: 'string' } },
    });
    const appUserIndexes = await AppUser.collection.indexes();
    expect(appUserIndexes.some((i) => Object.keys(i.key).some((k) => k.includes('clientRecordId')))).toBe(false);
  });

  it('is idempotent to rebuild at every startup', async () => {
    await NeckAngleRecordModel.createIndexes();
    const named = (await NeckAngleRecordModel.collection.indexes()).filter(
      (i) => i.name === CLIENT_RECORD_ID_INDEX_NAME
    );
    expect(named).toHaveLength(1);
  });

  it('indexes neither legacy records without the field nor null IDs, so they never collide', async () => {
    await insert({});
    await insert({});
    await insert({ clientRecordId: null });
    await insert({ clientRecordId: null });

    expect(await NeckAngleRecordModel.countDocuments({ appUserId: userId })).toBe(4);
  });

  it('rejects a second record with the same user and ID with a recognised duplicate-key error', async () => {
    await insert({ clientRecordId: 'abc' });
    const error = await insert({ clientRecordId: 'abc' }).catch((e: unknown) => e);

    expect(isClientRecordIdDuplicateError(error)).toBe(true);
  });

  it('allows the same ID for different users and IDs that differ only in case or whitespace', async () => {
    await insert({ clientRecordId: 'abc' });
    await insert({ clientRecordId: 'abc', appUserId: otherUserId });
    await insert({ clientRecordId: 'ABC' });
    await insert({ clientRecordId: ' abc' });

    expect(await NeckAngleRecordModel.countDocuments({})).toBe(4);
  });

  it('stores one record and one embedded copy for concurrent submissions of the same reading', async () => {
    const batch = () =>
      NeckAngleService.postBatchNeckAngleRecordAsync({
        appUserId: userId,
        angles: 0,
        neckAngleRecords: [
          {
            appUserId: userId,
            angle: 35,
            dateTimeRecorded: new Date('2026-12-08T13:00:00.554Z'),
            clientRecordId: 'm4k2p9x-a81fe3d2',
            context: 'in-use',
          },
        ] as any,
      });

    const results = await Promise.all(Array.from({ length: 8 }, batch));
    await batch(); // a later retry after a lost response

    expect(results.every((ok) => ok === true)).toBe(true);
    const stored = await NeckAngleRecordModel.find({ appUserId: userId }).lean();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ clientRecordId: 'm4k2p9x-a81fe3d2', context: 'in-use' });
    const user = await AppUser.findById(userId).lean<{ neckAngleRecords: Array<{ _id: unknown }> }>();
    expect(user!.neckAngleRecords).toHaveLength(1);
    expect(String(user!.neckAngleRecords[0]._id)).toBe(String(stored[0]._id));
  });

  it('repairs a missing embedded copy when a reading is retried', async () => {
    // As if the first attempt stored the record and then failed to embed it.
    const saved = await NeckAngleRecordModel.create({
      appUserId: userId,
      angle: 35,
      craniumVertebralAngle: 55,
      dateTimeRecorded: new Date('2026-12-08T13:00:00.554Z'),
      counter: 1,
      clientRecordId: 'orphan',
    });

    await NeckAngleService.postBatchNeckAngleRecordAsync({
      appUserId: userId,
      angles: 0,
      neckAngleRecords: [
        { appUserId: userId, angle: 35, dateTimeRecorded: new Date('2026-12-08T13:00:00.554Z'), clientRecordId: 'orphan' },
      ] as any,
    });

    expect(await NeckAngleRecordModel.countDocuments({ appUserId: userId })).toBe(1);
    const user = await AppUser.findById(userId).lean<{ neckAngleRecords: Array<{ _id: unknown }> }>();
    expect(user!.neckAngleRecords.map((c) => String(c._id))).toEqual([String(saved._id)]);
  });
});
