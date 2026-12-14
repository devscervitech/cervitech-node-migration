import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';

// NECK-01 request validation for POST /neck-angle/records/batch, through the
// real route and controller. Authentication and the service are test doubles.

vi.mock('../../src/utils/token.util', () => ({
  InvalidTokenError: class extends Error {},
  isUserTokenRole: (role: string) => ['APP_USER', 'BACKOFFICE_USER'].includes(role),
  TokenUtil: {
    verifyUserTokenWithAccount: vi.fn(async () => ({
      payload: { userId: 'owner', role: 'APP_USER' },
      account: { userId: 'owner', role: 'APP_USER' },
    })),
  },
}));
vi.mock('../../src/models/TokenBlacklist', () => ({ default: { findOne: vi.fn(async () => null) } }));
vi.mock('../../src/services/JobScheduler', () => ({ JobScheduler: {} }));
vi.mock('../../src/services/appUserServices/neckAngle.service', () => ({
  NeckAngleService: { postBatchNeckAngleRecordAsync: vi.fn(async () => true) },
}));

import neckRoutes from '../../src/routes/neckAngle.routes';
import { NeckAngleService } from '../../src/services/appUserServices/neckAngle.service';
import { swaggerSpec } from '../../src/config/swagger';

const postBatch = vi.mocked(NeckAngleService.postBatchNeckAngleRecordAsync);

async function send(body: unknown) {
  const app = express();
  app.use(express.json());
  app.use('/neck-angle', neckRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/neck-angle/records/batch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

const record = (overrides: Record<string, unknown> = {}) => ({
  appUserId: 'owner',
  clientRecordId: 'm4k2p9x-a81fe3d2',
  angle: 35,
  context: 'in-use',
  dateTimeRecorded: '2026-12-08T13:00:00.554Z',
  ...overrides,
});

const sentRecords = () => (postBatch.mock.calls[0][0] as any).neckAngleRecords as Record<string, unknown>[];

beforeEach(() => {
  postBatch.mockClear();
  postBatch.mockResolvedValue(true);
});
afterEach(() => vi.clearAllMocks());

describe('POST /neck-angle/records/batch validation (NECK-01)', () => {
  it('accepts the documented client payload and returns the unchanged success shape', async () => {
    const { status, body } = await send({ appUserId: 'owner', neckAngleRecords: [record()] });

    expect(status).toBe(200);
    expect(body).toEqual({ statusCode: 200, message: 'Successful', data: true });
    expect(sentRecords()[0]).toMatchObject({ clientRecordId: 'm4k2p9x-a81fe3d2', context: 'in-use', angle: 35 });
    expect(sentRecords()[0].dateTimeRecorded).toEqual(new Date('2026-12-08T13:00:00.554Z'));
  });

  it('accepts readings that arrive late, in a batch, after a background wake (PUSH-01)', async () => {
    const takenAt = (hoursAgo: number) => new Date(Date.now() - hoursAgo * 60 * 60 * 1000).toISOString();

    const { status } = await send({
      neckAngleRecords: [
        record({ clientRecordId: 'queued-1', dateTimeRecorded: takenAt(26) }),
        record({ clientRecordId: 'queued-2', dateTimeRecorded: takenAt(1) }),
      ],
    });

    expect(status).toBe(200);
    expect(sentRecords()).toHaveLength(2);
  });

  it('accepts a legacy record with neither clientRecordId nor context', async () => {
    const { status } = await send({
      neckAngleRecords: [{ angle: 35, dateTimeRecorded: '2026-12-08T13:00:00.554Z' }],
    });

    expect(status).toBe(200);
    expect(sentRecords()[0]).not.toHaveProperty('clientRecordId');
    expect(sentRecords()[0]).not.toHaveProperty('context');
  });

  it('passes clientRecordId through exactly, without trimming or case-folding', async () => {
    const id = '  MiXeD-ü/Id  ';
    expect((await send({ neckAngleRecords: [record({ clientRecordId: id })] })).status).toBe(200);
    expect(sentRecords()[0].clientRecordId).toBe(id);
  });

  it('accepts a clientRecordId of exactly 128 characters', async () => {
    expect((await send({ neckAngleRecords: [record({ clientRecordId: 'x'.repeat(128) })] })).status).toBe(200);
  });

  it.each(['in-use', 'in-motion', 'static', 'flat', 'upside-down', 'unknown'])('accepts context %s', async (context) => {
    expect((await send({ neckAngleRecords: [record({ context })] })).status).toBe(200);
    expect(sentRecords()[0].context).toBe(context);
  });

  it('assigns every record to the authenticated user, whatever the body says', async () => {
    await send({ appUserId: 'victim', neckAngleRecords: [record({ appUserId: 'victim' })] });

    const model = postBatch.mock.calls[0][0] as any;
    expect(model.appUserId).toBe('owner');
    expect(model.neckAngleRecords[0].appUserId).toBe('owner');
  });

  it('keeps accepting extra fields older app builds send', async () => {
    expect((await send({ angles: 3, neckAngleRecords: [record({ counter: 4, craniumVertebralAngle: 50 })] })).status).toBe(200);
  });

  it.each([
    ['an empty clientRecordId', { clientRecordId: '' }],
    ['a numeric clientRecordId', { clientRecordId: 12345 }],
    ['a null clientRecordId', { clientRecordId: null }],
    ['an object clientRecordId', { clientRecordId: { $gt: '' } }],
    ['a clientRecordId over 128 characters', { clientRecordId: 'x'.repeat(129) }],
    ['an unknown context', { context: 'walking' }],
    ['a context in the wrong case', { context: 'IN-USE' }],
    ['a numeric context', { context: 1 }],
    ['a null context', { context: null }],
    ['a missing angle', { angle: undefined }],
    ['a non-numeric angle', { angle: 'steep' }],
    ['a missing dateTimeRecorded', { dateTimeRecorded: undefined }],
    ['an invalid dateTimeRecorded', { dateTimeRecorded: 'yesterday' }],
  ])('rejects %s with 400 and stores nothing', async (_label, overrides) => {
    const { status, body } = await send({ neckAngleRecords: [record(), record(overrides)] });

    expect(status).toBe(400);
    expect(body).toMatchObject({ statusCode: 400, message: 'BadRequest', data: null });
    expect(typeof body.error).toBe('string');
    expect(postBatch).not.toHaveBeenCalled();
  });

  it.each([
    ['no neckAngleRecords', {}],
    ['an empty neckAngleRecords', { neckAngleRecords: [] }],
    ['a non-array neckAngleRecords', { neckAngleRecords: record() }],
    ['a non-object record', { neckAngleRecords: ['35'] }],
  ])('rejects %s with 400', async (_label, body) => {
    expect((await send(body)).status).toBe(400);
    expect(postBatch).not.toHaveBeenCalled();
  });

  it('returns 500 when storage fails, so the client keeps the batch to retry', async () => {
    postBatch.mockRejectedValueOnce(new Error('not primary'));

    const { status, body } = await send({ neckAngleRecords: [record()] });

    expect(status).toBe(500);
    expect(body).toMatchObject({ statusCode: 500, data: null });
  });
});

describe('POST /neck-angle/records/batch OpenAPI (NECK-01)', () => {
  const spec = swaggerSpec as any;

  it('documents the request body with the registered Joi-derived schema', () => {
    const operation = spec.paths['/neck-angle/records/batch'].post;
    expect(operation.requestBody.content['application/json'].schema).toEqual({
      $ref: '#/components/schemas/NeckAngleBatchRequest',
    });
    expect(operation.security).toEqual([{ bearerAuth: [] }]);
    expect(Object.keys(operation.responses).sort()).toEqual(['200', '400', '401', '403', '500']);
  });

  it('describes clientRecordId and the context values from the same schema the controller validates', () => {
    const batch = spec.components.schemas.NeckAngleBatchRequest;
    const item = batch.properties.neckAngleRecords.items;

    expect(batch.required).toEqual(['neckAngleRecords']);
    expect(item.required).toEqual(['angle', 'dateTimeRecorded']);
    expect(item.properties.clientRecordId).toMatchObject({ type: 'string', minLength: 1, maxLength: 128 });
    expect(item.properties.context.enum).toEqual(['in-use', 'in-motion', 'static', 'flat', 'upside-down', 'unknown']);
  });
});
