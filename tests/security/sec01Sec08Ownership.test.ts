// B16 SEC-01 / SEC-08 regression protection.
//
// SEC-01: clinical records written for another user through a body-supplied
//         appUserId.
// SEC-08: other users' personal data read without authentication or ownership.
//
// Neither reproduces at the current baseline. These tests keep it that way by
// driving the real application (createApp, the /api/v1 mounts and the real
// middleware chain) and asserting which identity reaches the service layer.
// Only token verification, the blacklist lookup and the services are replaced,
// with spies on the real classes; real JWT verification is covered in
// realJwtRouteAuth.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Express, Response } from 'express';
import type { Server } from 'node:http';
import { createApp } from '../../src/app';
import {
  authenticateJWT,
  authorizeRole,
  requireAccessLevel,
  requireWritable,
} from '../../src/middlewares/auth.middleware';
import { TokenUtil } from '../../src/utils/token.util';
import TokenBlacklist from '../../src/models/TokenBlacklist';
import { NeckAngleService } from '../../src/services/appUserServices/neckAngle.service';
import { GoalService } from '../../src/services/goal.service';
import { TransactionService } from '../../src/services/transaction.service';
import { AppUserService } from '../../src/services/appUserServices/appUserService.service';
import { GetUserDataService } from '../../src/services/appUserServices/getUserData';
import { UserController } from '../../src/controllers/user.controller';
import type { AuthenticatedRequest } from '../../src/middlewares/auth.middleware';
import usersRoutes from '../../src/routes/users.routes';
import neckAngleRoutes from '../../src/routes/neckAngle.routes';
import goalsRoutes from '../../src/routes/goals.routes';
import transactionRoutes from '../../src/routes/transaction.routes';
import fcmRoutes from '../../src/routes/fcm.routes';
import authRoutes from '../../src/routes/auth.routes';
import backOfficeUserRoutes from '../../src/routes/backOfficeUser.routes';
import healthRoutes from '../../src/routes/health.routes';
import probeRoutes from '../../src/routes/probe.routes';

const OWNER = 'owner-account-id';
const VICTIM = 'victim-account-id';
const ONLY_APP_USERS = { success: false, message: 'Access denied. Only APP_USERs are allowed.' };

function app(): Express {
  return createApp({ ...process.env, FRONTEND_URL: 'https://backoffice.example.com', NODE_ENV: 'production' });
}

async function send(
  method: string,
  path: string,
  options: { token?: string; body?: unknown } = {}
): Promise<{ status: number; body: any }> {
  const server: Server = app().listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as any).port}/api/v1${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : undefined };
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
}

beforeEach(() => {
  vi.spyOn(TokenBlacklist, 'findOne').mockResolvedValue(null as any);
  // 'app' is the owner's app-user session; 'office' is a back-office session.
  vi.spyOn(TokenUtil, 'verifyUserTokenWithAccount').mockImplementation(async (token: string) => {
    if (token === 'office') {
      return {
        payload: { userId: 'office-id', role: 'BACKOFFICE_USER' },
        account: { role: 'BACKOFFICE_USER', userId: 'office-id', accessLevel: 'ADMIN', readOnly: false },
      };
    }
    return {
      payload: { userId: OWNER, role: 'APP_USER' },
      account: { role: 'APP_USER', userId: OWNER, username: 'owner', email: 'owner@example.com' },
    };
  });
});

afterEach(() => vi.restoreAllMocks());

// ---------------------------------------------------------------------------
// Inventory: every user-data route must authenticate and then check the role.
//
// The inspector is fail-closed. It walks every layer of a router in order:
//   - route layers: one chain per HTTP method (a guard on GET never counts for
//     POST on the same path);
//   - nested routers: inspected recursively, inheriting the guards already
//     applied at that point;
//   - root-level router.use() guards: credited to every later route;
//   - anything else (an unknown router.use() function that could answer
//     requests itself, path-scoped middleware whose coverage cannot be read
//     from Express 5 layers, a layer without a handler): reported as a
//     problem, so the test fails instead of skipping it.
// ---------------------------------------------------------------------------
const AUTHENTICATE = authenticateJWT.name;
const ROLE_CHECK = authorizeRole('APP_USER').name;
// Router-level middleware that only calls next() or rejects, and so may be
// credited to the routes after it.
const KNOWN_GUARDS = new Set([AUTHENTICATE, ROLE_CHECK, requireAccessLevel('ADMIN').name, requireWritable.name]);

interface Inventory {
  routes: Array<{ key: string; chain: string[] }>;
  problems: string[];
}

function inspectRouter(
  name: string,
  router: any,
  prefix = '',
  inherited: string[] = [],
  out: Inventory = { routes: [], problems: [] }
): Inventory {
  if (!Array.isArray(router?.stack)) {
    out.problems.push(`${name}${prefix}: not an Express router (no layer stack to inspect)`);
    return out;
  }
  let applied = inherited;
  (router.stack as any[]).forEach((layer, index) => {
    const where = `${name}${prefix} layer #${index} (${layer?.name || 'anonymous'})`;

    if (layer?.route) {
      const route = layer.route;
      for (const method of Object.keys(route.methods)) {
        // Handlers registered with .all() have no method and run for every verb.
        const own = (route.stack as any[])
          .filter((l) => l.method === undefined || l.method === method)
          .map((l) => l.handle?.name || '<anonymous>');
        const verb = method === '_all' ? 'ALL' : method.toUpperCase();
        out.routes.push({ key: `${name} ${verb} ${prefix}${route.path}`, chain: [...applied, ...own] });
      }
      return;
    }

    const handle = layer?.handle;
    if (typeof handle !== 'function') {
      out.problems.push(`${where}: layer has no callable handler`);
      return;
    }

    if (Array.isArray(handle.stack)) {
      // Express 5 does not keep the mount path of router.use('/path', sub) on
      // the layer. Such routes get a placeholder prefix: they are still fully
      // checked, but can never match one of the explicit exceptions.
      inspectRouter(name, handle, layer.slash ? prefix : `${prefix}<mounted at layer #${index}>`, applied, out);
      return;
    }

    if (layer.slash && KNOWN_GUARDS.has(handle.name)) {
      applied = [...applied, handle.name];
      return;
    }

    out.problems.push(
      `${where}: router.use() middleware the inventory cannot verify ` +
        (layer.slash
          ? '(not a known guard, so it could answer requests itself)'
          : '(path-scoped, so the routes it covers cannot be determined)') +
        '. Review it and extend the inventory before relying on it.'
    );
  });
  return out;
}

describe('route inventory inspector', () => {
  const handler = function handler(_req: any, res: any) {
    res.end();
  };

  it('keeps per-method chains, credits root-level guards only after they are added, and recurses', () => {
    const nested = express.Router();
    nested.get('/inner', handler);
    const router = express.Router();
    router.get('/before', handler);
    router.use(authenticateJWT);
    router.route('/multi').get(authorizeRole('APP_USER'), handler).post(handler);
    router.use(nested);
    router.use('/mounted', nested);

    const { routes, problems } = inspectRouter('t', router);
    const chains = Object.fromEntries(routes.map((r) => [r.key, r.chain]));

    expect(problems).toEqual([]);
    expect(chains['t GET /before']).toEqual(['handler']);
    expect(chains['t GET /multi']).toEqual([AUTHENTICATE, ROLE_CHECK, 'handler']);
    expect(chains['t POST /multi']).toEqual([AUTHENTICATE, 'handler']);
    expect(chains['t GET /inner']).toEqual([AUTHENTICATE, 'handler']);
    expect(chains['t GET <mounted at layer #4>/inner']).toEqual([AUTHENTICATE, 'handler']);
  });

  it('reports middleware it cannot verify instead of skipping it', () => {
    const router = express.Router();
    router.use(function debugDump(_req: any, res: any) {
      res.json({});
    });
    router.use('/scoped', authenticateJWT);

    const { problems } = inspectRouter('t', router);

    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/debugDump.*not a known guard/);
    expect(problems[1]).toMatch(/authenticateJWT.*path-scoped/);
  });
});

describe('route inventory', () => {
  const INVENTORIED: Array<[string, unknown]> = [
    ['users', usersRoutes],
    ['neck-angle', neckAngleRoutes],
    ['goals', goalsRoutes],
    ['transaction', transactionRoutes],
    ['fcm', fcmRoutes],
  ];
  // Routers mounted by the application that are deliberately not inventoried here.
  const NOT_INVENTORIED = new Map<unknown, string>([
    [authRoutes, 'public sign-in, sign-up and password reset (rate limited)'],
    [backOfficeUserRoutes, 'back-office account administration (backofficeSecurity tests)'],
    [healthRoutes, 'push health report (R5, out of scope)'],
    [probeRoutes, 'public liveness probe'],
  ]);
  // Unauthenticated by design: the single-use deletion token in the path is the credential.
  const PUBLIC = new Set([
    'users GET /me/deletion-requests/:token',
    'users DELETE /me/deletion-requests/:token',
    // Reminder-email unsubscribe: the signed token in the email link is the
    // credential, so these carry no session auth (EMAIL-03).
    'users GET /unsubscribe/:token',
    'users POST /unsubscribe/:token',
  ]);
  // Authenticated, any role: compute from the request only and read no stored user data.
  const ANY_ROLE = new Set(['neck-angle POST /weekly-averages', 'neck-angle GET /reports/current-day']);
  // Known unauthenticated test endpoints, removed by B6 (R6) and out of scope here.
  // Listed explicitly so any other new /fcm route is still checked.
  const OUT_OF_SCOPE = new Set(['fcm GET /test-push', 'fcm POST /test-scheduler', 'fcm POST /stop-scheduler']);

  const inventory: Inventory = { routes: [], problems: [] };
  for (const [name, router] of INVENTORIED) inspectRouter(name, router, '', [], inventory);

  it('classifies every router mounted by the application', () => {
    const mounted = ((app() as any).router.stack as any[]).filter((layer) => Array.isArray(layer.handle?.stack));
    const inventoried = new Set(INVENTORIED.map(([, router]) => router));

    const unclassified = mounted
      .filter((layer) => !inventoried.has(layer.handle) && !NOT_INVENTORIED.has(layer.handle))
      .map((layer) => `router with routes: ${(layer.handle.stack as any[]).map((l) => l.route?.path ?? l.name).join(', ')}`);
    expect(unclassified, 'a router mounted in src/app.ts is neither inventoried nor explicitly excluded').toEqual([]);

    for (const [name, router] of INVENTORIED) {
      expect(mounted.some((layer) => layer.handle === router), `${name} router is not mounted by the application`).toBe(true);
    }
  });

  it('can inspect every layer of the inventoried routers', () => {
    expect(inventory.problems).toEqual([]);
  });

  it('lists every exception as a route that still exists', () => {
    const keys = new Set(inventory.routes.map((r) => r.key));
    for (const key of [...PUBLIC, ...ANY_ROLE, ...OUT_OF_SCOPE]) expect(keys.has(key), key).toBe(true);
  });

  it('authenticates every non-public route before its handler', () => {
    for (const { key, chain } of inventory.routes) {
      if (PUBLIC.has(key) || OUT_OF_SCOPE.has(key)) continue;
      const auth = chain.indexOf(AUTHENTICATE);
      expect(auth, `${key}: ${chain.join(' > ')}`).toBeGreaterThanOrEqual(0);
      expect(auth, key).toBeLessThan(chain.length - 1);
    }
  });

  it('checks the caller role after authentication on every user-data route', () => {
    for (const { key, chain } of inventory.routes) {
      if (PUBLIC.has(key) || ANY_ROLE.has(key) || OUT_OF_SCOPE.has(key)) continue;
      const auth = chain.indexOf(AUTHENTICATE);
      const role = chain.indexOf(ROLE_CHECK);
      expect(role, `${key}: ${chain.join(' > ')}`).toBeGreaterThan(auth);
      expect(role, key).toBeLessThan(chain.length - 1);
    }
  });
});

// ---------------------------------------------------------------------------
// SEC-01: the record owner is the token subject, whatever the body says.
// ---------------------------------------------------------------------------
describe('SEC-01: body-supplied owners are ignored on clinical writes', () => {
  it('assigns the top-level batch and every record to the token subject', async () => {
    const post = vi.spyOn(NeckAngleService, 'postBatchNeckAngleRecordAsync').mockResolvedValue(true);

    const { status } = await send('POST', '/neck-angle/records/batch', {
      token: 'app',
      body: {
        appUserId: VICTIM,
        neckAngleRecords: [
          { appUserId: VICTIM, angle: 10, dateTimeRecorded: '2026-12-01T10:00:00.000Z' },
          { appUserId: VICTIM, angle: 20, dateTimeRecorded: '2026-12-01T10:05:00.000Z' },
        ],
      },
    });

    expect(status).toBe(200);
    expect(post).toHaveBeenCalledTimes(1);
    const model = post.mock.calls[0][0] as any;
    expect(model.appUserId).toBe(OWNER);
    expect(model.neckAngleRecords).toHaveLength(2);
    for (const record of model.neckAngleRecords) expect(record.appUserId).toBe(OWNER);
    expect(JSON.stringify(model)).not.toContain(VICTIM);
  });

  it('turns a goal on for the token subject only, discarding body identity fields', async () => {
    const turnOn = vi.spyOn(GoalService, 'turnOnGoalAsync').mockResolvedValue(true);

    const { status } = await send('POST', '/goals/turn-on', {
      token: 'app',
      body: { appUserId: VICTIM, AppUserId: VICTIM, targetedAverageNeckAngle: 30, frequency: 'DAILY' },
    });

    expect(status).toBe(201);
    expect(turnOn).toHaveBeenCalledWith(OWNER, { targetedAverageNeckAngle: 30, frequency: 'DAILY' });
  });

  it('turns a goal off for the token subject', async () => {
    const turnOff = vi.spyOn(GoalService, 'turnOffGoalAsync').mockResolvedValue(true);

    const { status } = await send('PUT', '/goals/turn-off', { token: 'app', body: { appUserId: VICTIM } });

    expect(status).toBe(200);
    expect(turnOff).toHaveBeenCalledTimes(1);
    expect(turnOff.mock.calls[0][0]).toBe(OWNER);
  });

  it('records a transaction for the token subject', async () => {
    const record = vi.spyOn(TransactionService, 'transactionRecords').mockResolvedValue({ id: OWNER } as any);

    const { status } = await send('POST', '/transaction', {
      token: 'app',
      body: { appUserId: VICTIM, AppUserId: VICTIM, purchaseToken: 'purchase-token' },
    });

    expect(status).toBe(201);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0]).toBe(OWNER);
  });
});

// ---------------------------------------------------------------------------
// SEC-08: reads are scoped to the token subject; query/body identity is ignored.
// ---------------------------------------------------------------------------
describe('SEC-08: personal data reads are scoped to the token subject', () => {
  it('reads goal history for the token subject only', async () => {
    const read = vi.spyOn(GoalService, 'getAllGoalsByIdAsync').mockResolvedValue([]);

    const { status } = await send('GET', `/goals/user-goals?appUserId=${VICTIM}`, { token: 'app' });

    expect(status).toBe(200);
    expect(read).toHaveBeenCalledWith(OWNER);
  });

  it('lists transactions for the token subject only', async () => {
    const list = vi.spyOn(TransactionService, 'getTransactionRecordsByUserId').mockResolvedValue([]);

    const { status } = await send('GET', `/transaction?appUserId=${VICTIM}`, { token: 'app' });

    expect(status).toBe(200);
    expect(list).toHaveBeenCalledWith(OWNER);
  });

  it("returns 404, not another user's transaction, when the record is not the caller's", async () => {
    const byId = vi
      .spyOn(TransactionService, 'getTransactionRecordById')
      .mockImplementation(async (userId: string, id: string) =>
        userId === OWNER && id === 'own-transaction' ? ({ id } as any) : (null as any)
      );

    const own = await send('GET', '/transaction/own-transaction', { token: 'app' });
    const other = await send('GET', '/transaction/someone-elses-transaction', { token: 'app' });

    expect(own.status).toBe(200);
    expect(other.status).toBe(404);
    expect(other.body).toEqual({ error: 'Transaction record not found.' });
    expect(byId).toHaveBeenNthCalledWith(1, OWNER, 'own-transaction');
    expect(byId).toHaveBeenNthCalledWith(2, OWNER, 'someone-elses-transaction');
  });

  it('reads the push preference of the token subject only', async () => {
    const status = vi.spyOn(GetUserDataService, 'getAllowPushNotificationStatus').mockResolvedValue(true);

    const res = await send('GET', `/users/me/allow-push-notification?id=${VICTIM}`, { token: 'app' });

    expect(res.status).toBe(200);
    expect(status).toHaveBeenCalledWith(OWNER);
  });
});

// ---------------------------------------------------------------------------
// PUT /users/me: identity comes from req.user, never from Id/id/_id in the body.
// ---------------------------------------------------------------------------
describe('PUT /users/me identity', () => {
  it('updates the token subject even when the body names another account', async () => {
    const update = vi.spyOn(AppUserService, 'updateUser').mockResolvedValue({ id: OWNER } as any);

    const { status, body } = await send('PUT', '/users/me', {
      token: 'app',
      body: { Id: VICTIM, id: VICTIM, _id: VICTIM, firstName: 'Updated' },
    });

    expect(status).toBe(200);
    expect(body).toEqual({ success: true, message: 'User profile updated successfully.', data: { id: OWNER } });
    expect(update).toHaveBeenCalledTimes(1);
    expect(update.mock.calls[0][0]).toBe(OWNER);
    expect(update.mock.calls[0][1]).toMatchObject({ firstName: 'Updated' });
  });

  it('refuses without an authenticated user instead of falling back to a body-supplied id', async () => {
    // The route guard normally rejects this first; the handler must still fail
    // closed if it is ever reached without req.user. The stub keeps a regression
    // failing on the assertions below rather than reaching the real service.
    const update = vi.spyOn(AppUserService, 'updateUser').mockResolvedValue({ id: VICTIM } as any);
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
    const req = { body: { Id: VICTIM, id: VICTIM, _id: VICTIM, firstName: 'Updated' } } as AuthenticatedRequest;

    await UserController.updateUser(req, res as unknown as Response);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ success: false, message: 'Unauthorized. Please log in.' });
    expect(update).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Role separation: a back-office session cannot act on app-user resources.
// (App-user sessions on back-office reads are covered in userRoutes.test.ts.)
// ---------------------------------------------------------------------------
describe('back-office sessions cannot use app-user routes', () => {
  const APP_USER_ROUTES: Array<[string, string, unknown?]> = [
    ['POST', '/neck-angle/records/batch', { neckAngleRecords: [{ angle: 10, dateTimeRecorded: '2026-12-01T10:00:00.000Z' }] }],
    ['POST', '/goals/turn-on', { targetedAverageNeckAngle: 30, frequency: 'DAILY' }],
    ['GET', '/goals/user-goals'],
    ['POST', '/transaction', { purchaseToken: 'purchase-token' }],
    ['GET', '/transaction'],
    ['PUT', '/users/me', { firstName: 'Updated' }],
    ['GET', '/users/me/allow-push-notification'],
  ];

  it('returns 403 and never reaches the service', async () => {
    // Stubbed so that a regressed guard fails on the assertions below instead
    // of reaching a real service (and waiting on Mongoose without a database).
    const services = [
      vi.spyOn(NeckAngleService, 'postBatchNeckAngleRecordAsync').mockResolvedValue(true),
      vi.spyOn(GoalService, 'turnOnGoalAsync').mockResolvedValue(true),
      vi.spyOn(GoalService, 'getAllGoalsByIdAsync').mockResolvedValue([]),
      vi.spyOn(TransactionService, 'transactionRecords').mockResolvedValue({} as any),
      vi.spyOn(TransactionService, 'getTransactionRecordsByUserId').mockResolvedValue([]),
      vi.spyOn(AppUserService, 'updateUser').mockResolvedValue({} as any),
      vi.spyOn(GetUserDataService, 'getAllowPushNotificationStatus').mockResolvedValue(true),
    ];

    for (const [method, path, body] of APP_USER_ROUTES) {
      const res = await send(method, path, { token: 'office', body });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.body, `${method} ${path}`).toEqual(ONLY_APP_USERS);
    }
    for (const service of services) expect(service).not.toHaveBeenCalled();
  });
});
