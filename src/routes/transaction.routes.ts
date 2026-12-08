import express from 'express';
import { TransactionController } from '../controllers/transaction.controller';
import { authenticateJWT, authorizeRole } from '../middlewares/auth.middleware';

const router = express.Router();

/**
 * @openapi
 * /transaction:
 *   get:
 *     tags: [Transaction]
 *     description: Transaction timestamps are maintained as createdOn and updatedOn.
 *     summary: List the authenticated user's transaction records
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Records found
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Authenticated app-user token required
 *       404:
 *         description: No transaction records found for this user
 */
router.get('/', authenticateJWT, authorizeRole('APP_USER'), TransactionController.getTransactionRecordsByUserId);

/**
 * @openapi
 * /transaction/{id}:
 *   get:
 *     tags: [Transaction]
 *     summary: Get one of the authenticated user's transaction records by ID
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *     responses:
 *       200:
 *         description: Record found
 *       400:
 *         description: Invalid transaction ID
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Authenticated app-user token required
 *       404:
 *         description: Transaction record not found
 */
router.get('/:id', authenticateJWT, authorizeRole('APP_USER'), TransactionController.getTransactionRecordById);

/**
 * @openapi
 * /transaction:
 *   post:
 *     tags: [Transaction]
 *     summary: Verify a Google Play subscription purchase and record it
 *     description: >
 *       Requires purchaseToken, packageName, and subscriptionId. subscriptionId
 *       carries the Google Play base-plan ID (cervitech-123 monthly or
 *       cervitech-1234 yearly), not the product ID. The backend verifies the
 *       token with purchases.subscriptionsv2 and requires a single line item
 *       whose productId is in the GOOGLE_PLAY_SUBSCRIPTION_IDS product allowlist
 *       (cervitech_premium_01) and whose offerDetails.basePlanId equals the
 *       submitted base plan. hasPaid is granted only when Google reports an
 *       entitled state (active, grace period, or canceled-but-unexpired).
 *       Client status and paymentRef never authorize access. Amount must be
 *       positive. Replaying the same token for the same user is idempotent.
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/TransactionRequest'
 *     responses:
 *       201:
 *         description: >
 *           Purchase verified and recorded. entitlementStatus may still be
 *           pending or not_entitled, in which case hasPaid is not granted.
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/TransactionEntitlementResponse'
 *       400:
 *         description: >
 *           Invalid request (TRANSACTION_AMOUNT_INVALID), unsupported package
 *           (UNSUPPORTED_PACKAGE_NAME) or base plan (UNSUPPORTED_SUBSCRIPTION_ID),
 *           purchase token rejected by Google (PURCHASE_TOKEN_INVALID), or the
 *           verified purchase is for another product (PURCHASE_PRODUCT_MISMATCH)
 *           or base plan (PURCHASE_BASE_PLAN_MISMATCH)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/TransactionErrorResponse'
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Authenticated app-user token required
 *       409:
 *         description: The purchase is already associated with a different account (PURCHASE_ALREADY_OWNED)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/TransactionErrorResponse'
 *       500:
 *         description: >
 *           Server-side Google Play configuration or access problem
 *           (GOOGLE_PLAY_CONFIGURATION_MISSING, GOOGLE_PLAY_CONFIGURATION_INVALID,
 *           GOOGLE_PLAY_CREDENTIALS_INVALID, GOOGLE_PLAY_AUTHENTICATION_FAILED,
 *           GOOGLE_PLAY_PERMISSION_DENIED) or TRANSACTION_INTERNAL_ERROR
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/TransactionErrorResponse'
 *       502:
 *         description: Unexpected response from Google Play (GOOGLE_PLAY_UPSTREAM_ERROR)
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/TransactionErrorResponse'
 *       503:
 *         description: >
 *           Google Play temporarily unavailable, rate-limited or timed out
 *           (GOOGLE_PLAY_UNAVAILABLE, GOOGLE_PLAY_RATE_LIMITED,
 *           GOOGLE_PLAY_REQUEST_TIMEOUT); safe to retry
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/TransactionErrorResponse'
 */
router.post('/', authenticateJWT, authorizeRole('APP_USER'), TransactionController.createTransactionRecord);

export default router;
