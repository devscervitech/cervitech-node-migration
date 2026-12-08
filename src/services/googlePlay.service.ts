import { google, androidpublisher_v3 } from 'googleapis';
import { logger } from '../utils/logger';
import { TransactionError } from '../utils/transactionError';

export type PlayEntitlementStatus = 'entitled' | 'pending' | 'not_entitled';

export interface PlaySubscriptionVerification {
  status: PlayEntitlementStatus;
  subscriptionState: string | null;
  expiryTimeMillis: number | null;
  // The Play product ID (e.g. cervitech_premium_01) and base-plan ID (e.g.
  // cervitech-123) of the verified line item, as reported by Google.
  productId: string;
  basePlanId: string;
}

/**
 * Play Console has two identifiers per subscription:
 *   - the product ID (the subscription itself), e.g. `cervitech_premium_01`
 *   - one base-plan ID per billing period, e.g. `cervitech-123` (monthly)
 *     and `cervitech-1234` (yearly)
 *
 * GOOGLE_PLAY_SUBSCRIPTION_IDS is the allowlist of PRODUCT IDs. This map is
 * the explicit list of base plans accepted for each product. The mobile app
 * submits the base-plan ID in `subscriptionId`; it is accepted only if
 * Google reports it on the same line item as an allowlisted product.
 */
export const PLAY_PRODUCT_BASE_PLANS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  cervitech_premium_01: Object.freeze(['cervitech-123', 'cervitech-1234']),
});

const SERVICE_ACCOUNT_KEY_INVALID_MESSAGE =
  'Google Play service-account credentials are incorrectly formatted. A valid service-account JSON key (raw JSON or Base64-encoded JSON) is required.';

const credentialsInvalid = () =>
  new TransactionError('GOOGLE_PLAY_CREDENTIALS_INVALID', SERVICE_ACCOUNT_KEY_INVALID_MESSAGE, 500);

// Strict Base64 (standard alphabet, padded). Whitespace/newlines are
// removed first, since some secret stores wrap long values.
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export interface GooglePlayServiceAccountCredentials {
  type: 'service_account';
  client_email: string;
  private_key: string;
  [key: string]: unknown;
}

/**
 * Parses GOOGLE_PLAY_SERVICE_ACCOUNT_KEY. Accepts either the raw service-account
 * JSON (what the deployed environment uses) or the same JSON Base64-encoded.
 * Both forms go through the same structural validation. Errors never include
 * any part of the supplied value.
 */
export function parseServiceAccountKey(raw: string): GooglePlayServiceAccountCredentials {
  const trimmed = raw.trim();
  if (!trimmed) throw credentialsInvalid();

  let json: string;
  if (trimmed.startsWith('{')) {
    json = trimmed;
  } else {
    const compact = trimmed.replace(/\s+/g, '');
    if (!BASE64_PATTERN.test(compact)) throw credentialsInvalid();
    json = Buffer.from(compact, 'base64').toString('utf8').trim();
    if (!json.startsWith('{')) throw credentialsInvalid();
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw credentialsInvalid();
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw credentialsInvalid();

  const candidate = parsed as Record<string, unknown>;
  if (
    candidate.type !== 'service_account' ||
    typeof candidate.client_email !== 'string' ||
    !candidate.client_email.includes('@') ||
    typeof candidate.private_key !== 'string' ||
    !candidate.private_key.includes('PRIVATE KEY')
  ) {
    throw credentialsInvalid();
  }

  return candidate as GooglePlayServiceAccountCredentials;
}

// #08: independently verifies Play purchases via the Android Publisher API
// so a modified client can't fabricate a Completed transaction. Requires a
// Google Cloud service account (Finance/Orders access in Play Console)
// configured via GOOGLE_PLAY_SERVICE_ACCOUNT_KEY -- see ENVIRONMENT_VARIABLES.md.
//
// Uses purchases.subscriptionsv2.get -- the v1 purchases.subscriptions.get
// endpoint the original ticket named has been retired by Google; v2 is the
// only one this installed googleapis version (and Google's current API)
// exposes.
export class GooglePlayService {
  private static authClient: InstanceType<typeof google.auth.GoogleAuth> | null = null;

  static isConfigured(): boolean {
    return Boolean(
      process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_KEY &&
        process.env.GOOGLE_PLAY_PACKAGE_NAME &&
        process.env.GOOGLE_PLAY_SUBSCRIPTION_IDS
    );
  }

  private static getAuth() {
    if (!this.authClient) {
      const raw = process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_KEY;

      if (!raw) {
        throw new TransactionError(
          'GOOGLE_PLAY_CONFIGURATION_MISSING',
          'Google Play purchase verification is not configured. The service account key is missing.',
          500
        );
      }

      const credentials = parseServiceAccountKey(raw);

      this.authClient = new google.auth.GoogleAuth({
        credentials,
        scopes: ['https://www.googleapis.com/auth/androidpublisher'],
      });
    }

    return this.authClient;
  }

  private static getClient(): androidpublisher_v3.Androidpublisher {
    return google.androidpublisher({ version: 'v3', auth: this.getAuth() });
  }

  // The v2 lookup itself needs only packageName + purchaseToken. basePlanId
  // is the value the mobile app submits as `subscriptionId` (e.g.
  // cervitech-123); it is checked against the explicit product → base-plan
  // map before calling Google, then against the line item Google returns.
  static async verifySubscriptionPurchase(params: {
    packageName: string;
    basePlanId: string;
    purchaseToken: string;
  }): Promise<PlaySubscriptionVerification> {
    const expectedPackage = process.env.GOOGLE_PLAY_PACKAGE_NAME;

    // Product IDs only (e.g. cervitech_premium_01) — never base-plan IDs.
    const allowedProducts = (process.env.GOOGLE_PLAY_SUBSCRIPTION_IDS ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean);

    if (!expectedPackage) {
      throw new TransactionError(
        'GOOGLE_PLAY_CONFIGURATION_MISSING',
        'Google Play purchase verification is not configured. The application package name is missing.',
        500
      );
    }

    if (!allowedProducts.length) {
      throw new TransactionError(
        'GOOGLE_PLAY_CONFIGURATION_MISSING',
        'Google Play purchase verification is not configured. No subscription products have been allowlisted.',
        500
      );
    }

    // Allowlisted products that have known base plans. If none do, the
    // allowlist is misconfigured (most likely base-plan IDs were entered
    // instead of product IDs) and every purchase would be rejected; report
    // that as a server configuration problem, not a client error.
    const productsWithBasePlans = allowedProducts.filter((productId) =>
      Object.prototype.hasOwnProperty.call(PLAY_PRODUCT_BASE_PLANS, productId)
    );

    if (!productsWithBasePlans.length) {
      throw new TransactionError(
        'GOOGLE_PLAY_CONFIGURATION_INVALID',
        'Google Play purchase verification is misconfigured. The subscription allowlist must contain product IDs with known base plans.',
        500
      );
    }

    if (params.packageName !== expectedPackage) {
      throw new TransactionError(
        'UNSUPPORTED_PACKAGE_NAME',
        'The supplied package name is not registered for this application.',
        400
      );
    }

    const isAcceptedBasePlan = (productId: string, basePlanId: string) =>
      productsWithBasePlans.includes(productId) &&
      PLAY_PRODUCT_BASE_PLANS[productId].includes(basePlanId);

    if (!productsWithBasePlans.some((productId) => isAcceptedBasePlan(productId, params.basePlanId))) {
      throw new TransactionError(
        'UNSUPPORTED_SUBSCRIPTION_ID',
        'The supplied subscription ID is not supported by this application.',
        400
      );
    }

    const client = this.getClient();

    let data: androidpublisher_v3.Schema$SubscriptionPurchaseV2;

    try {
      const response = await client.purchases.subscriptionsv2.get({
        packageName: params.packageName,
        token: params.purchaseToken,
      });

      data = response.data;
    } catch (error: any) {
      const httpStatus = error?.response?.status;
      const errorCode = error?.code;

      logger.warn('Play purchase verification request failed', {
        packageName: params.packageName,
        basePlanId: params.basePlanId,
        httpStatus,
        errorCode,
        error: error?.message,
      });

      if (httpStatus === 400 || httpStatus === 404) {
        throw new TransactionError(
          'PURCHASE_TOKEN_INVALID',
          'Google Play could not verify this purchase token. The purchase may be invalid, unrecognized, or associated with a different application.',
          400
        );
      }

      if (httpStatus === 401) {
        throw new TransactionError(
          'GOOGLE_PLAY_AUTHENTICATION_FAILED',
          'The server could not authenticate with the Google Play Developer API. Please contact support.',
          500
        );
      }

      if (httpStatus === 403) {
        throw new TransactionError(
          'GOOGLE_PLAY_PERMISSION_DENIED',
          'The configured Google service account does not have sufficient permissions to verify purchases.',
          500
        );
      }

      if (httpStatus === 429) {
        throw new TransactionError(
          'GOOGLE_PLAY_RATE_LIMITED',
          'Google Play has temporarily limited verification requests. Please retry later.',
          503
        );
      }

      if (
        httpStatus === 408 ||
        (typeof errorCode === 'string' &&
          ['ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNABORTED'].includes(errorCode))
      ) {
        throw new TransactionError(
          'GOOGLE_PLAY_REQUEST_TIMEOUT',
          'The request to Google Play timed out before purchase verification could be completed.',
          503
        );
      }

      if (typeof httpStatus === 'number' && httpStatus >= 500) {
        throw new TransactionError(
          'GOOGLE_PLAY_UNAVAILABLE',
          'Google Play is temporarily unavailable. Purchase verification could not be completed.',
          503
        );
      }

      if (!httpStatus) {
        throw new TransactionError(
          'GOOGLE_PLAY_UNAVAILABLE',
          'Google Play could not be reached. Purchase verification could not be completed.',
          503
        );
      }

      throw new TransactionError(
        'GOOGLE_PLAY_UPSTREAM_ERROR',
        'Google Play returned an unexpected response while verifying the purchase.',
        502
      );
    }

    const lineItems = data.lineItems ?? [];

    // productId and basePlanId must both match on the SAME line item — a
    // purchase containing an allowlisted product on one line and the
    // submitted base plan on another does not verify.
    const matchingItems = lineItems.filter(
      (item) =>
        typeof item.productId === 'string' &&
        item.offerDetails?.basePlanId === params.basePlanId &&
        isAcceptedBasePlan(item.productId, params.basePlanId)
    );

    if (!matchingItems.length) {
      const hasAllowedProduct = lineItems.some(
        (item) => typeof item.productId === 'string' && productsWithBasePlans.includes(item.productId)
      );

      if (!hasAllowedProduct) {
        throw new TransactionError(
          'PURCHASE_PRODUCT_MISMATCH',
          'The verified purchase does not match the requested subscription product.',
          400
        );
      }

      throw new TransactionError(
        'PURCHASE_BASE_PLAN_MISMATCH',
        'The verified purchase does not match the submitted subscription plan.',
        400
      );
    }

    const productId = matchingItems[0].productId!;

    const expiryTimeMillis = matchingItems.reduce<number | null>((latest, item) => {
      if (!item.expiryTime) return latest;
      const t = new Date(item.expiryTime).getTime();
      if (Number.isNaN(t)) return latest;
      return latest === null ? t : Math.max(latest, t);
    }, null);
    const notExpired = expiryTimeMillis !== null && expiryTimeMillis > Date.now();

    const state = data.subscriptionState ?? null;
    let status: PlayEntitlementStatus;
    if (state === 'SUBSCRIPTION_STATE_ACTIVE' || state === 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD') {
      status = 'entitled';
    } else if (state === 'SUBSCRIPTION_STATE_CANCELED' && notExpired) {
      // Canceled just turns off auto-renew; access continues until expiry.
      status = 'entitled';
    } else if (state === 'SUBSCRIPTION_STATE_PENDING') {
      status = 'pending';
    } else {
      status = 'not_entitled';
    }

    return {
      status,
      subscriptionState: state,
      expiryTimeMillis,
      productId,
      basePlanId: params.basePlanId,
    };
  }
}
