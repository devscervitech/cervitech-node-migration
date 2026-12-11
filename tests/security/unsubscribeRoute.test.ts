// Reminder-email unsubscribe (EMAIL-03): a token-in-link endpoint that works
// with no session. These tests mount the real users router and controller so
// the route ordering, auth posture (none), and both shapes — a browser GET
// landing page and the RFC 8058 one-click POST — are all exercised. The token
// and the AppUser write are the only things mocked.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from 'express';

vi.mock('../../src/utils/token.util', () => {
  class InvalidTokenError extends Error {}
  return {
    InvalidTokenError,
    isUserTokenRole: (r: string) => ['APP_USER', 'BACKOFFICE_USER'].includes(r),
    TokenUtil: {
      // Only the unsubscribe purpose is accepted; 'valid' decodes to a user, anything else throws.
      verifyToken: vi.fn((token: string, purpose: string) => {
        if (purpose !== 'email_unsubscribe') throw new Error('Token is not valid for this operation');
        if (token === 'valid') return { userId: 'owner', purpose };
        throw new Error('Invalid or expired general token');
      }),
      verifyUserTokenWithAccount: vi.fn(),
    },
  };
});

const updateOne = vi.fn(async (..._args: any[]) => ({ matchedCount: 1 }));
vi.mock('../../src/models/AppUser', () => ({ default: { updateOne: (...a: any[]) => updateOne(...a) } }));

import userRoutes from '../../src/routes/users.routes';
import { swaggerSpec } from '../../src/config/swagger';

async function request(method: 'GET' | 'POST', path: string, auth?: string) {
  const app = express();
  app.use(express.json());
  app.use('/users', userRoutes);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as any).port}${path}`, {
      method,
      headers: auth ? { Authorization: `Bearer ${auth}` } : {},
    });
    const contentType = res.headers.get('content-type') ?? '';
    const text = await res.text();
    let body: any;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    return { status: res.status, contentType, text, body };
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  updateOne.mockResolvedValue({ matchedCount: 1 });
});

describe('unsubscribe from reminder emails (no sign-in)', () => {
  it('one-click POST opts the user out and returns 200', async () => {
    const { status, body } = await request('POST', '/users/unsubscribe/valid');
    expect(status).toBe(200);
    expect(body.success).toBe(true);
    expect(updateOne).toHaveBeenCalledWith({ _id: 'owner' }, { $set: { allowReminderEmails: false } });
  });

  it('browser GET opts the user out and returns an HTML confirmation page', async () => {
    const { status, contentType, text } = await request('GET', '/users/unsubscribe/valid');
    expect(status).toBe(200);
    expect(contentType).toMatch(/text\/html/);
    expect(text.toLowerCase()).toContain('unsubscribed');
    expect(updateOne).toHaveBeenCalledWith({ _id: 'owner' }, { $set: { allowReminderEmails: false } });
  });

  it('works with no Authorization header (the token is the credential, not a session)', async () => {
    const { status } = await request('POST', '/users/unsubscribe/valid');
    expect(status).not.toBe(401);
    expect(status).toBe(200);
  });

  it('rejects an invalid or expired token with 400 and writes nothing', async () => {
    const post = await request('POST', '/users/unsubscribe/bad');
    expect(post.status).toBe(400);
    const get = await request('GET', '/users/unsubscribe/bad');
    expect(get.status).toBe(400);
    expect(updateOne).not.toHaveBeenCalled();
  });

  it('is idempotent: a second POST still succeeds', async () => {
    await request('POST', '/users/unsubscribe/valid');
    const { status } = await request('POST', '/users/unsubscribe/valid');
    expect(status).toBe(200);
  });

  it('is not shadowed by the back-office /:id route', async () => {
    // `/unsubscribe/:token` is registered above `/:id`; if it were not, the GET
    // would hit the authenticated back-office profile handler and 401/403.
    const { status } = await request('GET', '/users/unsubscribe/valid');
    expect(status).toBe(200);
  });
});

describe('OpenAPI', () => {
  it('documents GET and POST /users/unsubscribe/{token} as public (no bearer auth)', () => {
    const path = (swaggerSpec as any).paths['/users/unsubscribe/{token}'];
    expect(path).toBeDefined();
    expect(path.get).toBeDefined();
    expect(path.post).toBeDefined();
    // Public routes carry no per-operation security entry.
    expect(path.get.security).toBeUndefined();
    expect(path.post.security).toBeUndefined();
  });
});
