export interface TransactionViewModel {
  id?: string;
  // Required unless purchaseToken is present (#08: a Play-verified purchase
  // uses the purchase token as the payment reference and derives status
  // server-side instead).
  paymentRef?: string;
  amount: number;
  status?: number;
  transDate: Date;
  description?: string;
  purchaseToken?: string;
  packageName?: string;
  // Mobile contract: carries the Google Play BASE-PLAN ID (e.g. cervitech-123
  // or cervitech-1234), not the product ID. The name is kept for
  // compatibility with shipped clients.
  subscriptionId?: string;
}

/**
 * POST /transaction success body. Deliberately limited to the transaction and
 * the resulting entitlement: no profile fields and no device/push tokens.
 */
export interface TransactionEntitlementResponse {
  transactionId: string;
  // TRANSACTION_STATUS value (0 Pending, 1 Completed, 2 Failed).
  status: number;
  entitlementStatus: 'entitled' | 'pending' | 'not_entitled';
  // The user's premium flag after this request was processed.
  hasPaid: boolean;
  // Play product ID verified by Google (e.g. cervitech_premium_01).
  productId: string;
  // Submitted base-plan ID, verified against the same Play line item.
  basePlanId: string;
  // ISO-8601 expiry of the verified line item, if Google reported one.
  expiryTime: string | null;
}
