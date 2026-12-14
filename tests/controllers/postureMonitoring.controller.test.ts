import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { AddressInfo } from 'node:net';

// PUSH-01: PUT /users/me/posture-monitoring through the real route and
// controller. Authentication and the preferences service are test doubles.

vi.mock('../../src/utils/token.util', () => ({
  InvalidTokenError: class extends Error {},
  isUserTokenRole: (role: string) => ['APP_USER', 'BACKOFFICE_USER'].includes(role),
  TokenUtil: {
    verifyUserTokenWithAccount: vi.fn(async (token: string) => {
      const role = token === 'office' ? 'BACKOFFICE_USER' : 'APP_USER';
      return { payload: { userId: 'owner', role }, account: { userId: 'owner', role, accessLevel: 'ADMIN', readOnly: false } };
    }),
  },
}));
vi.mock('../../src/models/TokenBlacklist', () => ({ default: { findOne: vi.fn(async () => null) } }));
vi.mock('../../src/services/appUserServices/postureMonitoring.service', () => ({
  updatePostureMonitoring: vi.fn(),
  getPostureMonitoring: vi.fn(),
}));

import usersRoutes from '../../src/routes/users.routes';
import {
  getPostureMonitoring,
  updatePostureMonitoring,
} from '../../src/services/appUserServices/postureMonitoring.service';
import { swaggerSpec } from '../../src/config/swagger';

const update = vi.mocked(updatePostureMonitoring);
const read = vi.mocked(getPostureMonitoring);

async function call(method: 'GET' | 'PUT', body: unknown, auth: string | null) {
  const app = express();
  app.use(express.json());
  app.use('/users', usersRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/users/me/posture-monitoring`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
      ...(method === 'PUT' ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: (await res.json()) as any };
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

const send = (body: unknown, auth: string | null = 'app') => call('PUT', body, auth);
const fetchPreferences = (auth: string | null = 'app') => call('GET', undefined, auth);

beforeEach(() => {
  read.mockReset();
  update.mockReset();
  update.mockImplementation(async (_userId, value) => ({
    postureMonitoringEnabled: value.enabled,
    timezone: value.timezone ?? null,
  }));
});

describe('PUT /users/me/posture-monitoring (PUSH-01)', () => {
  it('enables monitoring with a valid IANA time zone for the authenticated user', async () => {
    const { status, body } = await send({ enabled: true, timezone: 'Africa/Lagos' });

    expect(status).toBe(200);
    expect(body).toMatchObject({
      success: true,
      data: { postureMonitoringEnabled: true, timezone: 'Africa/Lagos' },
    });
    expect(update).toHaveBeenCalledWith('owner', { enabled: true, timezone: 'Africa/Lagos' });
  });

  it.each(['UTC', 'America/Argentina/Salta', 'Asia/Kolkata', 'Etc/GMT+1'])('accepts IANA zone %s', async (timezone) => {
    expect((await send({ enabled: true, timezone })).status).toBe(200);
  });

  it('disables monitoring without a time zone', async () => {
    const { status, body } = await send({ enabled: false });

    expect(status).toBe(200);
    expect(body.data.postureMonitoringEnabled).toBe(false);
    expect(update).toHaveBeenCalledWith('owner', { enabled: false });
  });

  it.each([
    ['enabling without a time zone', { enabled: true }],
    ['an unknown time zone', { enabled: true, timezone: 'Mars/Olympus_Mons' }],
    ['a UTC offset instead of an IANA name', { enabled: true, timezone: '+01:00' }],
    ['an abbreviation that is not a zone', { enabled: true, timezone: 'WAT' }],
    ['an empty time zone', { enabled: true, timezone: '' }],
    ['a non-string time zone', { enabled: true, timezone: 1 }],
    ['an invalid time zone while disabling', { enabled: false, timezone: 'nowhere' }],
    ['enabled as a string', { enabled: 'true', timezone: 'Africa/Lagos' }],
    ['enabled missing', { timezone: 'Africa/Lagos' }],
    ['an unknown field', { enabled: false, allowPushNotifications: true }],
  ])('rejects %s with 400 and saves nothing', async (_label, body) => {
    const response = await send(body);

    expect(response.status).toBe(400);
    expect(response.body.success).toBe(false);
    expect(update).not.toHaveBeenCalled();
  });

  it('returns 404 for a missing or deleted account', async () => {
    update.mockResolvedValueOnce(null);
    expect((await send({ enabled: false })).status).toBe(404);
  });

  it('requires authentication', async () => {
    expect((await send({ enabled: false }, null)).status).toBe(401);
    expect(update).not.toHaveBeenCalled();
  });

  it('is limited to app users', async () => {
    expect((await send({ enabled: false }, 'office')).status).toBe(403);
    expect(update).not.toHaveBeenCalled();
  });

  it('documents the endpoint with the Joi-derived request schema', () => {
    const spec = swaggerSpec as any;
    const operation = spec.paths['/users/me/posture-monitoring'].put;

    expect(operation.security).toEqual([{ bearerAuth: [] }]);
    expect(operation.requestBody.content['application/json'].schema).toEqual({
      $ref: '#/components/schemas/PostureMonitoringRequest',
    });
    expect(Object.keys(operation.responses).sort()).toEqual(['200', '400', '401', '403', '404']);
    const schema = spec.components.schemas.PostureMonitoringRequest;
    expect(schema.required).toEqual(['enabled']);
    expect(schema.properties.enabled.type).toBe('boolean');
    expect(schema.properties.timezone).toMatchObject({ type: 'string', maxLength: 64 });
    expect(operation.responses['200'].content['application/json'].schema.allOf[1].properties.data).toEqual({
      $ref: '#/components/schemas/PostureMonitoringPreferences',
    });
  });
});

describe('GET /users/me/posture-monitoring (PUSH-01)', () => {
  it('returns enabled consent and the stored time zone for the authenticated user', async () => {
    read.mockResolvedValueOnce({ postureMonitoringEnabled: true, timezone: 'Asia/Kolkata' });

    const { status, body } = await fetchPreferences();

    expect(status).toBe(200);
    expect(body).toMatchObject({ success: true, data: { postureMonitoringEnabled: true, timezone: 'Asia/Kolkata' } });
    expect(read).toHaveBeenCalledWith('owner');
  });

  it('returns disabled consent with the time zone kept from before', async () => {
    read.mockResolvedValueOnce({ postureMonitoringEnabled: false, timezone: 'Africa/Lagos' });

    const { status, body } = await fetchPreferences();

    expect(status).toBe(200);
    expect(body.data).toEqual({ postureMonitoringEnabled: false, timezone: 'Africa/Lagos' });
  });

  it('returns timezone null when none is stored', async () => {
    read.mockResolvedValueOnce({ postureMonitoringEnabled: false, timezone: null });

    const { status, body } = await fetchPreferences();

    expect(status).toBe(200);
    expect(body.data).toEqual({ postureMonitoringEnabled: false, timezone: null });
  });

  it('returns 404 for a missing or deleted account', async () => {
    read.mockResolvedValueOnce(null);
    expect((await fetchPreferences()).status).toBe(404);
  });

  it('returns 500 without details when the read fails', async () => {
    read.mockRejectedValueOnce(new Error('connection reset'));
    const { status, body } = await fetchPreferences();
    expect(status).toBe(500);
    expect(JSON.stringify(body)).not.toContain('connection reset');
  });

  it('requires authentication and an app-user token', async () => {
    expect((await fetchPreferences(null)).status).toBe(401);
    expect((await fetchPreferences('office')).status).toBe(403);
    expect(read).not.toHaveBeenCalled();
  });

  it('is documented with the shared preferences schema', () => {
    const spec = swaggerSpec as any;
    const operation = spec.paths['/users/me/posture-monitoring'].get;

    expect(operation.security).toEqual([{ bearerAuth: [] }]);
    expect(operation.requestBody).toBeUndefined();
    expect(Object.keys(operation.responses).sort()).toEqual(['200', '401', '403', '404']);
    expect(operation.responses['200'].content['application/json'].schema.allOf[1].properties.data).toEqual({
      $ref: '#/components/schemas/PostureMonitoringPreferences',
    });
    const schema = spec.components.schemas.PostureMonitoringPreferences;
    expect(schema.required).toEqual(['postureMonitoringEnabled', 'timezone']);
    expect(schema.properties.timezone).toMatchObject({ type: 'string', nullable: true });
  });
});
