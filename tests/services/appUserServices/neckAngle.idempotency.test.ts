import { beforeEach, describe, expect, it, vi } from 'vitest';

// NECK-01: POST /neck-angle/records/batch must store a reading once per
// (appUserId, clientRecordId), however many times a lost response makes the
// app resend it. These tests run the real service against an in-memory store
// that enforces the unique index the way MongoDB does: the uniqueness check and
// the insert happen together, after an await, so concurrent saves interleave.

const INDEX_NAME = 'appUserId_clientRecordId_unique';

type Stored = {
  _id: string;
  appUserId: string;
  angle: number;
  craniumVertebralAngle: number;
  counter: number;
  dateTimeRecorded: Date;
  clientRecordId?: string;
  context?: string;
};
type FakeUser = { _id: string; prompt?: number; fcmToken?: string; neckAngleRecords: Stored[] };

const db = vi.hoisted(() => ({
  records: [] as any[],
  users: new Map<string, any>(),
  nextId: 1,
  saveFailure: null as null | (() => unknown),
  updateFailures: 0,
}));
const sendPush = vi.hoisted(() => vi.fn());
const responseRateSave = vi.hoisted(() => vi.fn());

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function duplicateKeyError(indexName: string, keyPattern: Record<string, number>) {
  return Object.assign(
    new Error(
      `E11000 duplicate key error collection: test.neckanglerecords index: ${indexName} dup key: { appUserId: "u1" }`
    ),
    { name: 'MongoServerError', code: 11000, keyPattern }
  );
}

vi.mock('../../../src/models/NeckAngleRecord', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/models/NeckAngleRecord')>();
  const snapshot = (doc: any): Stored => {
    const { save: _save, ...fields } = doc;
    return { ...fields };
  };
  const query = (result: () => unknown) => ({
    sort: () => Promise.resolve(result()),
    then: (onFulfilled: any, onRejected: any) => Promise.resolve(result()).then(onFulfilled, onRejected),
  });

  const Model = vi.fn(function (this: any, fields: Record<string, unknown>) {
    Object.assign(this, fields);
    this._id = `rec${db.nextId++}`;
    this.save = async () => {
      await tick();
      if (db.saveFailure) {
        const failure = db.saveFailure;
        db.saveFailure = null;
        throw failure();
      }
      if (
        typeof this.clientRecordId === 'string' &&
        db.records.some((r) => r.appUserId === this.appUserId && r.clientRecordId === this.clientRecordId)
      ) {
        throw duplicateKeyError(INDEX_NAME, { appUserId: 1, clientRecordId: 1 });
      }
      db.records.push(snapshot(this));
    };
  });

  return {
    ...actual,
    NeckAngleRecordModel: Object.assign(Model, {
      findOne: (filter: Record<string, unknown>) =>
        query(() => {
          const own = db.records.filter((r) =>
            Object.entries(filter).every(([key, value]) => r[key] === value)
          );
          if ('clientRecordId' in filter) return own[0] ?? null;
          return own.reduce<any>((last, r) => (!last || r.counter > last.counter ? r : last), null);
        }),
      find: (filter: { appUserId: string }) => ({
        sort: () => ({
          limit: (n: number) =>
            Promise.resolve(db.records.filter((r) => r.appUserId === filter.appUserId).slice(-n).reverse()),
        }),
      }),
    }),
  };
});

vi.mock('../../../src/models/AppUser', () => ({
  default: {
    findById: async (id: string) => db.users.get(id) ?? null,
    find: async (filter: { _id: string }) => (db.users.has(filter._id) ? [db.users.get(filter._id)] : []),
    updateOne: async (filter: Record<string, any>, update: { $push: { neckAngleRecords: Stored } }) => {
      await tick();
      // Filter and push are one step, as in a single-document MongoDB update.
      if (db.updateFailures > 0) {
        db.updateFailures--;
        throw new Error('appusers update failed');
      }
      const user = db.users.get(filter._id);
      const unlessId = filter['neckAngleRecords.clientRecordId']?.$ne;
      if (!user || (unlessId !== undefined && user.neckAngleRecords.some((c: Stored) => c.clientRecordId === unlessId))) {
        return { matchedCount: 0, modifiedCount: 0 };
      }
      const { save: _save, ...copy } = update.$push.neckAngleRecords as any;
      user.neckAngleRecords.push({ ...copy });
      return { matchedCount: 1, modifiedCount: 1 };
    },
  },
}));

vi.mock('../../../src/services/pushNotificationDriver', () => ({
  PushNotificationDriver: { sendPushNotification: (...args: unknown[]) => sendPush(...args) },
}));
vi.mock('../../../src/utils/utils', () => ({
  Utils: { compareAverageNeckAngle: vi.fn(async () => ['title', 'body']) },
}));
vi.mock('../../../src/models/ResponseRate', () => ({
  default: vi.fn(function (this: any) {
    this.save = responseRateSave;
  }),
}));

import { NeckAngleService, isClientRecordIdDuplicateError } from '../../../src/services/appUserServices/neckAngle.service';

const USER = 'u1';
const OTHER_USER = 'u2';
const TOKEN = 'ExponentPushToken[abc]';

function addUser(id: string, prompt = 1): FakeUser {
  const user: FakeUser = { _id: id, prompt, fcmToken: TOKEN, neckAngleRecords: [] };
  db.users.set(id, user);
  return user;
}

const reading = (overrides: Record<string, unknown> = {}) => ({
  appUserId: USER,
  angle: 35,
  dateTimeRecorded: new Date('2026-12-08T13:00:00.554Z'),
  clientRecordId: 'm4k2p9x-a81fe3d2',
  context: 'in-use',
  ...overrides,
});

const post = (...records: Record<string, unknown>[]) =>
  NeckAngleService.postBatchNeckAngleRecordAsync({
    appUserId: String(records[0]?.appUserId ?? USER),
    angles: 0,
    neckAngleRecords: records as any,
  });

const storedFor = (userId: string) => db.records.filter((r) => r.appUserId === userId);
const embeddedFor = (userId: string) => db.users.get(userId)!.neckAngleRecords as Stored[];

beforeEach(() => {
  db.records = [];
  db.users.clear();
  db.nextId = 1;
  db.saveFailure = null;
  db.updateFailures = 0;
  sendPush.mockReset().mockResolvedValue(true);
  responseRateSave.mockReset().mockResolvedValue(undefined);
});

describe('NECK-01 idempotent batch ingestion', () => {
  it('stores the first submission, and a retry with the same ID succeeds without storing it again', async () => {
    addUser(USER);

    await expect(post(reading())).resolves.toBe(true);
    await expect(post(reading())).resolves.toBe(true);

    expect(storedFor(USER)).toHaveLength(1);
    expect(storedFor(USER)[0]).toMatchObject({ clientRecordId: 'm4k2p9x-a81fe3d2', counter: 1, angle: 35 });
    expect(embeddedFor(USER)).toHaveLength(1);
    // prompt=1 notifies on every stored record: once for the original, never for the retry.
    expect(sendPush).toHaveBeenCalledTimes(1);
    expect(responseRateSave).toHaveBeenCalledTimes(1);
  });

  it('stores one record when concurrent requests carry the same user and ID, and both succeed', async () => {
    addUser(USER);

    const results = await Promise.all([post(reading()), post(reading()), post(reading())]);

    expect(results).toEqual([true, true, true]);
    expect(storedFor(USER)).toHaveLength(1);
    expect(embeddedFor(USER)).toHaveLength(1);
    expect(embeddedFor(USER)[0]._id).toBe(storedFor(USER)[0]._id);
    expect(sendPush).toHaveBeenCalledTimes(1);
  });

  it('allows the same clientRecordId for different users', async () => {
    addUser(USER);
    addUser(OTHER_USER);

    await post(reading());
    await post(reading({ appUserId: OTHER_USER }));

    expect(storedFor(USER)).toHaveLength(1);
    expect(storedFor(OTHER_USER)).toHaveLength(1);
    expect(embeddedFor(OTHER_USER)).toHaveLength(1);
  });

  it('returns success when every record in the batch is a retry', async () => {
    addUser(USER);
    const batch = [reading(), reading({ clientRecordId: 'second', angle: 40 })];
    await post(...batch);
    sendPush.mockClear();

    await expect(post(...batch)).resolves.toBe(true);

    expect(storedFor(USER)).toHaveLength(2);
    expect(embeddedFor(USER)).toHaveLength(2);
    expect(sendPush).not.toHaveBeenCalled();
  });

  it('stores a reading once when the same ID appears twice in one batch', async () => {
    addUser(USER);

    await expect(post(reading(), reading())).resolves.toBe(true);

    expect(storedFor(USER)).toHaveLength(1);
    expect(embeddedFor(USER)).toHaveLength(1);
  });

  it('stores only the new records of a batch that mixes retries and new readings', async () => {
    addUser(USER);
    await post(reading({ clientRecordId: 'a' }));

    await post(reading({ clientRecordId: 'a' }), reading({ clientRecordId: 'b' }));

    expect(storedFor(USER).map((r) => [r.clientRecordId, r.counter])).toEqual([
      ['a', 1],
      ['b', 2],
    ]);
  });

  it('still accepts legacy records without clientRecordId, storing each submission (no timestamp dedupe)', async () => {
    addUser(USER);
    const legacy = reading({ clientRecordId: undefined, context: undefined });
    delete (legacy as any).clientRecordId;
    delete (legacy as any).context;

    await expect(post(legacy)).resolves.toBe(true);
    await expect(post(legacy)).resolves.toBe(true);

    expect(storedFor(USER)).toHaveLength(2);
    expect(embeddedFor(USER)).toHaveLength(2);
    for (const record of storedFor(USER)) {
      expect(record).not.toHaveProperty('clientRecordId');
      expect(record).not.toHaveProperty('context');
    }
  });

  it('preserves clientRecordId exactly, without trimming or case-folding', async () => {
    addUser(USER);
    await post(reading({ clientRecordId: ' Abc-1 ' }));
    await post(reading({ clientRecordId: 'abc-1' }));

    expect(storedFor(USER).map((r) => r.clientRecordId)).toEqual([' Abc-1 ', 'abc-1']);
  });

  it.each(['in-use', 'in-motion', 'static', 'flat', 'upside-down', 'unknown'])(
    'stores context %s on the record and its embedded copy',
    async (context) => {
      addUser(USER);
      await post(reading({ context }));

      expect(storedFor(USER)[0].context).toBe(context);
      expect(embeddedFor(USER)[0].context).toBe(context);
    }
  );

  it('stores no context when the client sends none', async () => {
    addUser(USER);
    const withoutContext = reading();
    delete (withoutContext as any).context;

    await post(withoutContext);

    expect(storedFor(USER)[0]).not.toHaveProperty('context');
  });
});

describe('NECK-01 partial failures and side effects', () => {
  it('repairs a missing embedded copy on retry when the first attempt stored the record but failed to embed it', async () => {
    addUser(USER);
    db.updateFailures = 1;

    await expect(post(reading())).rejects.toThrow('appusers update failed');
    expect(storedFor(USER)).toHaveLength(1);
    expect(embeddedFor(USER)).toHaveLength(0);

    await expect(post(reading())).resolves.toBe(true);

    expect(storedFor(USER)).toHaveLength(1);
    expect(embeddedFor(USER)).toHaveLength(1);
    expect(embeddedFor(USER)[0]).toMatchObject({ _id: storedFor(USER)[0]._id, counter: 1 });
    // Known limitation: the notification due for this record is not sent on
    // the retry (at most once), rather than risking a duplicate.
    expect(sendPush).not.toHaveBeenCalled();
  });

  it('does not add a second embedded copy when a retry follows a fully stored reading', async () => {
    addUser(USER);
    await post(reading());

    await post(reading());
    await post(reading());

    expect(embeddedFor(USER)).toHaveLength(1);
  });

  it('does not notify again when the first attempt failed while notifying', async () => {
    addUser(USER);
    sendPush.mockRejectedValueOnce(new Error('push provider down'));

    await expect(post(reading())).rejects.toThrow('push provider down');
    await expect(post(reading())).resolves.toBe(true);

    expect(sendPush).toHaveBeenCalledTimes(1);
    expect(storedFor(USER)).toHaveLength(1);
    expect(embeddedFor(USER)).toHaveLength(1);
  });

  it('fails the request on a duplicate-key error from any other index', async () => {
    addUser(USER);
    db.saveFailure = () => duplicateKeyError('some_other_unique_index', { appUserId: 1, counter: 1 });

    await expect(post(reading())).rejects.toMatchObject({ code: 11000 });
    expect(storedFor(USER)).toHaveLength(0);
    expect(embeddedFor(USER)).toHaveLength(0);
  });

  it('fails the request on other database errors', async () => {
    addUser(USER);
    db.saveFailure = () => Object.assign(new Error('not primary'), { name: 'MongoServerError', code: 10107 });

    await expect(post(reading())).rejects.toThrow('not primary');
    expect(embeddedFor(USER)).toHaveLength(0);
  });

  it('fails the request on an idempotency-index duplicate for a record that sent no clientRecordId', async () => {
    addUser(USER);
    db.saveFailure = () => duplicateKeyError(INDEX_NAME, { appUserId: 1, clientRecordId: 1 });
    const legacy = reading();
    delete (legacy as any).clientRecordId;

    await expect(post(legacy)).rejects.toMatchObject({ code: 11000 });
  });
});

describe('isClientRecordIdDuplicateError', () => {
  it('matches a duplicate on the idempotency index by name', () => {
    expect(isClientRecordIdDuplicateError(duplicateKeyError(INDEX_NAME, { appUserId: 1, clientRecordId: 1 }))).toBe(true);
  });

  it('falls back to the key pattern when the message names no index', () => {
    const error = { code: 11000, message: 'E11000 duplicate key error', keyPattern: { clientRecordId: 1, appUserId: 1 } };
    expect(isClientRecordIdDuplicateError(error)).toBe(true);
  });

  it.each([
    ['another index by name', duplicateKeyError('email_1', { appUserId: 1, clientRecordId: 1 })],
    ['another key pattern', { code: 11000, message: 'E11000', keyPattern: { appUserId: 1 } }],
    ['a different code', { code: 11001, message: `index: ${INDEX_NAME} dup key: {}` }],
    ['a string code', { code: '11000', message: `index: ${INDEX_NAME} dup key: {}` }],
    ['a plain error', new Error('connection reset')],
    ['null', null],
    ['a string', 'E11000'],
  ])('rejects %s', (_label, error) => {
    expect(isClientRecordIdDuplicateError(error)).toBe(false);
  });
});
