import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  GooglePlayService,
  PLAY_PRODUCT_BASE_PLANS,
  parseServiceAccountKey,
} from '../../src/services/googlePlay.service';

/**
 * Google Play purchase verification tests.
 *
 * Covers configuration, product-ID / base-plan-ID separation, purchase-token
 * verification, entitlement-state mapping, credential parsing and Google Play
 * API failure handling.
 *
 * Google Play API responses are mocked so these tests make no real external
 * requests.
 */

const PACKAGE = 'com.hashnet.cervitech';
const PRODUCT = 'cervitech_premium_01';
const MONTHLY = 'cervitech-123';
const YEARLY = 'cervitech-1234';

const FUTURE = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
const PAST = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  (GooglePlayService as any).authClient = null;
});

const stubConfig = (allowlist = PRODUCT) => {
  vi.stubEnv('GOOGLE_PLAY_PACKAGE_NAME', PACKAGE);
  vi.stubEnv('GOOGLE_PLAY_SUBSCRIPTION_IDS', allowlist);
};

const mockGoogleResponse = (data: Record<string, unknown>) => {
  const get = vi.fn(async () => ({ data }));
  const getClientSpy = vi
    .spyOn(GooglePlayService as any, 'getClient')
    .mockReturnValue({ purchases: { subscriptionsv2: { get } } });
  return { get, getClientSpy };
};

const mockGoogleError = (error: unknown) => {
  const get = vi.fn().mockRejectedValue(error);
  vi.spyOn(GooglePlayService as any, 'getClient').mockReturnValue({
    purchases: { subscriptionsv2: { get } },
  });
  return get;
};

const lineItem = (productId: string, basePlanId: string | undefined, expiryTime = FUTURE) => ({
  productId,
  expiryTime,
  ...(basePlanId === undefined ? {} : { offerDetails: { basePlanId } }),
});

const verify = (basePlanId: string, overrides: Partial<{ packageName: string; purchaseToken: string }> = {}) =>
  GooglePlayService.verifySubscriptionPurchase({
    packageName: PACKAGE,
    basePlanId,
    purchaseToken: 'token',
    ...overrides,
  });

describe('configuration', () => {
  // Fails closed when no subscription products have been configured,
  // preventing unapproved purchases from being processed.
  it('fails closed without the product allowlist', async () => {
    stubConfig('');

    await expect(verify(MONTHLY)).rejects.toMatchObject({
      code: 'GOOGLE_PLAY_CONFIGURATION_MISSING',
      statusCode: 500,
    });
  });

  it('fails closed without the package name', async () => {
    vi.stubEnv('GOOGLE_PLAY_PACKAGE_NAME', '');
    vi.stubEnv('GOOGLE_PLAY_SUBSCRIPTION_IDS', PRODUCT);

    await expect(verify(MONTHLY)).rejects.toMatchObject({
      code: 'GOOGLE_PLAY_CONFIGURATION_MISSING',
      statusCode: 500,
    });
  });

  // The allowlist holds product IDs. Base-plan IDs entered by mistake would
  // otherwise reject every purchase as a client error.
  it('reports a base-plan-only allowlist as a server misconfiguration', async () => {
    stubConfig(`${MONTHLY},${YEARLY}`);
    const getClientSpy = vi.spyOn(GooglePlayService as any, 'getClient');

    await expect(verify(MONTHLY)).rejects.toMatchObject({
      code: 'GOOGLE_PLAY_CONFIGURATION_INVALID',
      statusCode: 500,
    });
    expect(getClientSpy).not.toHaveBeenCalled();
  });

  it('maps cervitech_premium_01 to exactly the monthly and yearly base plans', () => {
    expect(PLAY_PRODUCT_BASE_PLANS).toEqual({ [PRODUCT]: [MONTHLY, YEARLY] });
  });
});

describe('pre-verification checks (no Google call)', () => {
  it('rejects an unsupported package name before calling Google', async () => {
    stubConfig();
    const getClientSpy = vi.spyOn(GooglePlayService as any, 'getClient');

    await expect(verify(MONTHLY, { packageName: 'other.app' })).rejects.toMatchObject({
      code: 'UNSUPPORTED_PACKAGE_NAME',
      statusCode: 400,
    });
    expect(getClientSpy).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown base plan', 'cervitech-999'],
    // The product ID is not a base plan; the two identifiers are not interchangeable.
    ['the product ID in place of a base plan', PRODUCT],
  ])('rejects %s before calling Google', async (_label, submitted) => {
    stubConfig();
    const getClientSpy = vi.spyOn(GooglePlayService as any, 'getClient');

    await expect(verify(submitted)).rejects.toMatchObject({
      code: 'UNSUPPORTED_SUBSCRIPTION_ID',
      statusCode: 400,
    });
    expect(getClientSpy).not.toHaveBeenCalled();
  });

  it('does not accept cervitech base plans when cervitech_premium_01 is not allowlisted', async () => {
    stubConfig(`${PRODUCT}_disabled`);
    const getClientSpy = vi.spyOn(GooglePlayService as any, 'getClient');

    await expect(verify(MONTHLY)).rejects.toMatchObject({
      code: 'GOOGLE_PLAY_CONFIGURATION_INVALID',
    });
    expect(getClientSpy).not.toHaveBeenCalled();
  });
});

describe('product-ID / base-plan-ID separation', () => {
  it.each([MONTHLY, YEARLY])(
    'accepts base plan %s with product cervitech_premium_01',
    async (basePlanId) => {
      stubConfig();
      const { get } = mockGoogleResponse({
        subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
        lineItems: [lineItem(PRODUCT, basePlanId)],
      });

      const result = await verify(basePlanId);

      expect(result).toMatchObject({
        status: 'entitled',
        subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
        productId: PRODUCT,
        basePlanId,
        expiryTimeMillis: new Date(FUTURE).getTime(),
      });
      // v2 lookup is keyed only by package + token.
      expect(get).toHaveBeenCalledWith({ packageName: PACKAGE, token: 'token' });
    }
  );

  it('accepts a padded, multi-product allowlist', async () => {
    stubConfig(` other_product , ${PRODUCT} `);
    mockGoogleResponse({
      subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
      lineItems: [lineItem(PRODUCT, MONTHLY)],
    });

    await expect(verify(MONTHLY)).resolves.toMatchObject({ status: 'entitled' });
  });

  it('rejects a submitted base plan that differs from the one Google reports', async () => {
    stubConfig();
    mockGoogleResponse({
      subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
      lineItems: [lineItem(PRODUCT, YEARLY)],
    });

    await expect(verify(MONTHLY)).rejects.toMatchObject({
      code: 'PURCHASE_BASE_PLAN_MISMATCH',
      statusCode: 400,
    });
  });

  it('rejects a line item with no base plan', async () => {
    stubConfig();
    mockGoogleResponse({
      subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
      lineItems: [lineItem(PRODUCT, undefined)],
    });

    await expect(verify(MONTHLY)).rejects.toMatchObject({
      code: 'PURCHASE_BASE_PLAN_MISMATCH',
      statusCode: 400,
    });
  });

  it('rejects a Google response for a different product', async () => {
    stubConfig();
    mockGoogleResponse({
      subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
      lineItems: [lineItem('other_product', MONTHLY)],
    });

    await expect(verify(MONTHLY)).rejects.toMatchObject({
      code: 'PURCHASE_PRODUCT_MISMATCH',
      statusCode: 400,
    });
  });

  it('rejects a Google response with no line items', async () => {
    stubConfig();
    mockGoogleResponse({ subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE' });

    await expect(verify(MONTHLY)).rejects.toMatchObject({
      code: 'PURCHASE_PRODUCT_MISMATCH',
      statusCode: 400,
    });
  });

  // The product and base plan must be on the same line item, not satisfied
  // independently by two different ones.
  it('does not match product and base plan across different line items', async () => {
    stubConfig();
    mockGoogleResponse({
      subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
      lineItems: [lineItem(PRODUCT, YEARLY), lineItem('other_product', MONTHLY)],
    });

    await expect(verify(MONTHLY)).rejects.toMatchObject({
      code: 'PURCHASE_BASE_PLAN_MISMATCH',
      statusCode: 400,
    });
  });

  it('takes expiry from the matched line item only', async () => {
    stubConfig();
    mockGoogleResponse({
      subscriptionState: 'SUBSCRIPTION_STATE_CANCELED',
      lineItems: [lineItem(PRODUCT, MONTHLY, PAST), lineItem('other_product', 'x', FUTURE)],
    });

    await expect(verify(MONTHLY)).resolves.toMatchObject({
      status: 'not_entitled',
      expiryTimeMillis: new Date(PAST).getTime(),
    });
  });
});

describe('entitlement-state mapping', () => {
  // A successful Google response grants nothing by itself; only these states do.
  it.each([
    ['SUBSCRIPTION_STATE_ACTIVE', FUTURE, 'entitled'],
    ['SUBSCRIPTION_STATE_IN_GRACE_PERIOD', FUTURE, 'entitled'],
    ['SUBSCRIPTION_STATE_CANCELED', FUTURE, 'entitled'],
    ['SUBSCRIPTION_STATE_CANCELED', PAST, 'not_entitled'],
    ['SUBSCRIPTION_STATE_PENDING', FUTURE, 'pending'],
    ['SUBSCRIPTION_STATE_ON_HOLD', FUTURE, 'not_entitled'],
    ['SUBSCRIPTION_STATE_PAUSED', FUTURE, 'not_entitled'],
    ['SUBSCRIPTION_STATE_EXPIRED', PAST, 'not_entitled'],
    ['SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED', FUTURE, 'not_entitled'],
    ['SUBSCRIPTION_STATE_UNSPECIFIED', FUTURE, 'not_entitled'],
    [undefined, FUTURE, 'not_entitled'],
  ])('maps %s (expiry %s) to %s', async (subscriptionState, expiryTime, expected) => {
    stubConfig();
    mockGoogleResponse({
      subscriptionState,
      lineItems: [lineItem(PRODUCT, MONTHLY, expiryTime)],
    });

    await expect(verify(MONTHLY)).resolves.toMatchObject({ status: expected });
  });
});

describe('Google Play API failures', () => {
  // 400/404 mean the token cannot be verified and must not grant entitlement.
  it.each([400, 404])('rejects an unrecognized purchase token when Google returns %i', async (status) => {
    stubConfig();
    mockGoogleError({ response: { status }, message: 'Google API error' });

    await expect(verify(MONTHLY, { purchaseToken: 'invalid-token' })).rejects.toMatchObject({
      code: 'PURCHASE_TOKEN_INVALID',
      statusCode: 400,
    });
  });

  // Authentication/permission failures are server configuration issues,
  // not invalid purchases.
  it.each([401, 403])('treats Google authentication or permission failure (%i) as a server error', async (status) => {
    stubConfig();
    mockGoogleError({ response: { status }, message: 'Google API error' });

    await expect(verify(MONTHLY)).rejects.toMatchObject({
      code: status === 401 ? 'GOOGLE_PLAY_AUTHENTICATION_FAILED' : 'GOOGLE_PLAY_PERMISSION_DENIED',
      statusCode: 500,
    });
  });

  it('handles Google Play rate limiting', async () => {
    stubConfig();
    mockGoogleError({ response: { status: 429 }, message: 'Rate limit exceeded' });

    await expect(verify(MONTHLY)).rejects.toMatchObject({
      code: 'GOOGLE_PLAY_RATE_LIMITED',
      statusCode: 503,
    });
  });

  it('handles Google Play request timeouts', async () => {
    stubConfig();
    mockGoogleError({ response: { status: 408 }, message: 'Request timeout' });

    await expect(verify(MONTHLY)).rejects.toMatchObject({
      code: 'GOOGLE_PLAY_REQUEST_TIMEOUT',
      statusCode: 503,
    });
  });

  it.each([500, 503])('handles Google Play server errors (%i)', async (status) => {
    stubConfig();
    mockGoogleError({ response: { status }, message: 'Google server error' });

    await expect(verify(MONTHLY)).rejects.toMatchObject({
      code: 'GOOGLE_PLAY_UNAVAILABLE',
      statusCode: 503,
    });
  });

  it('handles unexpected Google Play API responses', async () => {
    stubConfig();
    mockGoogleError({ response: { status: 409 }, message: 'Unexpected Google API response' });

    await expect(verify(MONTHLY)).rejects.toMatchObject({
      code: 'GOOGLE_PLAY_UPSTREAM_ERROR',
      statusCode: 502,
    });
  });

  it('treats a network failure as a server error', async () => {
    stubConfig();
    mockGoogleError(new Error('Network unavailable'));

    await expect(verify(MONTHLY)).rejects.toMatchObject({
      code: 'GOOGLE_PLAY_UNAVAILABLE',
      statusCode: 503,
    });
  });
});

describe('service-account credentials', () => {
  const CLIENT_EMAIL = 'play-verifier@cervitech-test.iam.gserviceaccount.com';
  const PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANfakekeymaterial\n-----END PRIVATE KEY-----\n';
  const key = {
    type: 'service_account',
    project_id: 'cervitech-test',
    private_key_id: 'abc123',
    private_key: PRIVATE_KEY,
    client_email: CLIENT_EMAIL,
  };
  const rawJson = JSON.stringify(key);
  const base64 = Buffer.from(rawJson, 'utf8').toString('base64');

  const expectInvalidWithoutLeak = (value: string) => {
    let caught: any;
    try {
      parseServiceAccountKey(value);
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ code: 'GOOGLE_PLAY_CREDENTIALS_INVALID', statusCode: 500 });
    expect(caught.message).not.toContain('fakekeymaterial');
    expect(caught.message).not.toContain(CLIENT_EMAIL);
    expect(caught.message).not.toContain(value.slice(0, 20));
  };

  it('accepts the raw JSON key', () => {
    expect(parseServiceAccountKey(rawJson)).toEqual(key);
  });

  it('accepts raw JSON with surrounding whitespace', () => {
    expect(parseServiceAccountKey(`\n  ${rawJson}  \n`)).toEqual(key);
  });

  it('accepts the same key Base64-encoded', () => {
    expect(parseServiceAccountKey(base64)).toEqual(key);
  });

  it('accepts Base64 wrapped across lines', () => {
    const wrapped = base64.match(/.{1,64}/g)!.join('\n');
    expect(parseServiceAccountKey(wrapped)).toEqual(key);
  });

  it.each([
    ['empty value', '   '],
    ['malformed JSON', '{"type":"service_account",'],
    ['a JSON array', '[1,2,3]'],
    ['a non-service-account JSON', JSON.stringify({ ...key, type: 'authorized_user' })],
    ['JSON without a private key', JSON.stringify({ ...key, private_key: undefined })],
    ['JSON without a client email', JSON.stringify({ ...key, client_email: undefined })],
    ['a non-PEM private key', JSON.stringify({ ...key, private_key: 'not-a-key' })],
    ['invalid Base64', 'this is not base64!!'],
    ['Base64 of non-JSON text', Buffer.from('hello world').toString('base64')],
    ['Base64 of malformed JSON', Buffer.from('{"type":').toString('base64')],
    [
      'Base64 of an incomplete key',
      Buffer.from(JSON.stringify({ type: 'service_account', client_email: CLIENT_EMAIL })).toString('base64'),
    ],
    ['a file path', '/etc/secrets/google-play.json'],
  ])('rejects %s without echoing its contents', (_label, value) => {
    expectInvalidWithoutLeak(value);
  });

  it.each([
    ['raw JSON', rawJson],
    ['Base64', base64],
  ])('builds the Google auth client from a %s key without network access', (_label, value) => {
    vi.stubEnv('GOOGLE_PLAY_SERVICE_ACCOUNT_KEY', value);

    const auth = (GooglePlayService as any).getAuth();

    expect(auth).toBeTruthy();
    expect(auth.jsonContent).toMatchObject({ client_email: CLIENT_EMAIL });
  });

  it('fails verification with a credentials error, not the key, when the key is invalid', async () => {
    stubConfig();
    vi.stubEnv('GOOGLE_PLAY_SERVICE_ACCOUNT_KEY', JSON.stringify({ ...key, type: 'user' }));

    const error: any = await verify(MONTHLY).catch((e) => e);

    expect(error).toMatchObject({ code: 'GOOGLE_PLAY_CREDENTIALS_INVALID', statusCode: 500 });
    expect(JSON.stringify({ message: error.message, code: error.code })).not.toMatch(
      /fakekeymaterial|PRIVATE KEY|iam\.gserviceaccount/
    );
  });

  it('reports a missing key as a configuration error', async () => {
    stubConfig();
    vi.stubEnv('GOOGLE_PLAY_SERVICE_ACCOUNT_KEY', '');

    await expect(verify(MONTHLY)).rejects.toMatchObject({
      code: 'GOOGLE_PLAY_CONFIGURATION_MISSING',
      statusCode: 500,
    });
  });
});
