import mongoose from 'mongoose';
import TransactionRecord, { ITransactionRecord } from '../models/TransactionRecord';
import {
  TransactionEntitlementResponse,
  TransactionViewModel,
} from '../types/transaction.types';
import { AppUserService } from './appUserServices/appUserService.service';
import { CustomException } from '../utils/customException';
import { TransactionError } from '../utils/transactionError';
import { TRANSACTION_STATUS } from '../enums/transaction';
import { TransactionValidation } from '../validation/transactionValidation';
import {
  GooglePlayService,
  PlayEntitlementStatus,
  PlaySubscriptionVerification,
} from './googlePlay.service';

export class TransactionService {
  // Define your service methods here
  private static parseTransactionDate(value: unknown): Date {
    if (value instanceof Date) {
      if (!Number.isNaN(value.getTime())) return value;
      throw new CustomException('Invalid transaction date.');
    }

    if (typeof value === 'string') {
      const parsed = this.tryParseDateString(value);
      if (parsed) return parsed;
      throw new CustomException('Invalid transaction date.');
    }

    throw new CustomException('Invalid transaction date.');
  }

  private static tryParseDateString(value: string): Date | null {
    const isoDate = new Date(value);
    if (!Number.isNaN(isoDate.getTime())) return isoDate;

    const parts = value.split(/[\/\-.]/).map((part) => part.trim());
    if (parts.length !== 3) return null;

    const day = Number(parts[0]);
    const month = Number(parts[1]) - 1;
    const year = Number(parts[2]);

    if ([day, month, year].some((part) => Number.isNaN(part))) return null;

    const candidate = new Date(year, month, day);
    if (
      candidate.getFullYear() === year &&
      candidate.getMonth() === month &&
      candidate.getDate() === day
    ) {
      return candidate;
    }

    return null;
  }

  private static parseTransactionStatus(value: unknown): number {
    const status = typeof value === 'string' ? Number(value) : Number(value);
    const allowedStatuses = Object.values(TRANSACTION_STATUS) as number[];
    if (!Number.isInteger(status) || !allowedStatuses.includes(status)) {
      throw new CustomException('Invalid transaction status.');
    }
    return status;
  }

  private static mapPlayStatusToTransactionStatus(status: PlayEntitlementStatus): number {
    switch (status) {
      case 'entitled':
        return TRANSACTION_STATUS.Completed;
      case 'pending':
        return TRANSACTION_STATUS.Pending;
      case 'not_entitled':
        return TRANSACTION_STATUS.Failed;
    }
  }

  // Looks up an existing record by paymentRef (case/whitespace-normalized,
  // matching how it's stored below). Returns the record itself rather than
  // a boolean so the caller can tell "already recorded for THIS user"
  // (idempotent replay — fine) apart from "claimed by a DIFFERENT user"
  // (a real conflict) — see transactionRecords() below.
  static async findByPaymentRef(paymentRef: string): Promise<ITransactionRecord | null> {
    return TransactionRecord.findOne({ paymentRef: paymentRef.trim() });
  }

  static async paymentRefAlreadyExists(paymentRef: string): Promise<boolean> {
    return (await this.findByPaymentRef(paymentRef)) !== null;
  }

  // The POST /transaction response. Built from the record and Google's
  // verification only — never from the user profile — so no profile fields
  // or device/push tokens can leak into it.
  private static toEntitlementResponse(
    record: ITransactionRecord,
    verification: PlaySubscriptionVerification,
    hasPaid: boolean
  ): TransactionEntitlementResponse {
    return {
      transactionId: String(record._id),
      status: record.status,
      entitlementStatus: verification.status,
      hasPaid,
      productId: verification.productId,
      basePlanId: verification.basePlanId,
      expiryTime:
        verification.expiryTimeMillis === null
          ? null
          : new Date(verification.expiryTimeMillis).toISOString(),
    };
  }

  private static async currentHasPaid(appUserId: string): Promise<boolean> {
    const user = await AppUserService.getAppUserResponse(appUserId);
    return user.hasPaid === true;
  }

  static async transactionRecords(
    appUserId: string,
    transactionVM: TransactionViewModel
  ): Promise<TransactionEntitlementResponse> {
    const validationError = TransactionValidation.transactionValidation(transactionVM);

    if (validationError) {
      if (validationError.includes('"purchaseToken" is required')) {
        throw new TransactionError(
          'PURCHASE_TOKEN_INVALID',
          'A verified Google Play purchase token is required.',
          400
        );
      }

      if (
        validationError.includes('Amount must be a valid number') ||
        validationError.includes('Amount is required') ||
        validationError.includes('must be a positive number')
      ) {
        throw new TransactionError('TRANSACTION_AMOUNT_INVALID', validationError, 400);
      }

      throw new CustomException(validationError);
    }

    // Normalise validated string values before verification and storage.
    // Joi's trim() validates a trimmed value but does not update transactionVM.
    const purchaseToken = transactionVM.purchaseToken?.trim();
    const packageName = transactionVM.packageName?.trim();
    // Mobile contract: `subscriptionId` carries the base-plan ID
    // (cervitech-123 / cervitech-1234), not the Play product ID.
    const basePlanId = transactionVM.subscriptionId?.trim();

    if (!purchaseToken) {
      throw new TransactionError(
        'PURCHASE_TOKEN_INVALID',
        'A verified Google Play purchase token is required.',
        400
      );
    }

    const verification = await GooglePlayService.verifySubscriptionPurchase({
      packageName: packageName!,
      basePlanId: basePlanId!,
      purchaseToken,
    });

    // Only Google's entitlement state decides the status; a successful API
    // response on its own (e.g. an expired or on-hold subscription) does not.
    const status = this.mapPlayStatusToTransactionStatus(verification.status);
    const paymentRef = purchaseToken;

    // A user can legitimately submit more than one transaction over their
    // lifetime — resubscribing after a lapse/cancellation, a plan change,
    // even a retried request. What actually needs guarding against is the
    // SAME purchase token being claimed by a DIFFERENT user, or processed
    // as a brand-new record twice. This used to reject any user's second
    // transaction outright ("A record exists with this user id"), which
    // meant nobody could ever resubscribe or restore a purchase server-side
    // after their very first one — including during Play Console License
    // Testing, where test purchases auto-expire/cancel quickly specifically
    // so testers can repeat this.
    const existingByRef = await this.findByPaymentRef(paymentRef);
    if (existingByRef) {
      if (existingByRef.appUserId !== appUserId) {
        throw new TransactionError(
          'PURCHASE_ALREADY_OWNED',
          'This purchase is already associated with a different account.',
          409
        );
      }
      existingByRef.status = status;
      existingByRef.productId = verification.productId;
      // Keep the stored base plan in step with what Google just verified, so
      // the record and the subscription-sync job's re-verification don't keep
      // a stale plan after a replay with a different base plan.
      existingByRef.subscriptionId = verification.basePlanId;
      await existingByRef.save();
      // Same user, same token, already on file — idempotent replay (e.g. a
      // restore-purchases call, or the client retrying after a timeout on
      // a response that actually landed). Re-run entitlement in case the
      // first attempt saved the record but didn't finish granting it, but
      // don't create a duplicate record.
      const hasPaid =
        status === TRANSACTION_STATUS.Completed
          ? await this.grantEntitlement(existingByRef)
          : await this.currentHasPaid(appUserId);
      return this.toEntitlementResponse(existingByRef, verification, hasPaid);
    }

    const transaction = new TransactionRecord({
      appUserId,
      paymentRef,
      amount: transactionVM.amount,
      status,
      transDate: this.parseTransactionDate(transactionVM.transDate),
      description: transactionVM.description,
      purchaseToken,
      packageName,
      // Stored as submitted (the base-plan ID) for audit, and re-used by the
      // subscription-sync job when it re-verifies this record.
      subscriptionId: basePlanId,
      productId: verification.productId,
    });

    try {
      await transaction.save();
    } catch (error: any) {
      if (error?.code !== 11000) throw error;
      // Another request won the unique-index race. Reuse its record and
      // enforce ownership through the same verified replay path.
      return this.transactionRecords(appUserId, transactionVM);
    }

    const hasPaid =
      status === TRANSACTION_STATUS.Completed
        ? await this.grantEntitlement(transaction)
        : await this.currentHasPaid(appUserId);

    return this.toEntitlementResponse(transaction, verification, hasPaid);
  }

  // Grants hasPaid for a Completed transaction, guarding against granting
  // twice if the same record is ever re-processed (e.g. a future status
  // re-check via the Play Developer API). Returns the user's resulting
  // hasPaid flag.
  private static async grantEntitlement(transaction: ITransactionRecord): Promise<boolean> {
    if (transaction.entitlementGranted) {
      return this.currentHasPaid(transaction.appUserId);
    }

    const user = await AppUserService.grantPaidEntitlement(transaction.appUserId);

    transaction.entitlementGranted = true;
    await transaction.save();

    return user.hasPaid === true;
  }

  static async getAllTransactionRecords(): Promise<TransactionViewModel[]> {
    const transactionRecords = await TransactionRecord.find().lean();
    if (!transactionRecords) {
      throw new CustomException('No transaction records found.');
    }
    return transactionRecords;
  }

  static async getTransactionRecordById(
    appUserId: string,
    id: string
  ): Promise<TransactionViewModel | null> {
    if (!mongoose.isValidObjectId(id)) {
      throw new CustomException('Invalid transaction ID.');
    }

    const transactionRecord = await TransactionRecord.findOne({ _id: id, appUserId }).lean();
    if (!transactionRecord) {
      throw new CustomException('Transaction record not found.');
    }
    return transactionRecord;
  }

  static async getTransactionRecordsByUserId(appUserId: string): Promise<TransactionViewModel[]> {
    const transactionRecords = await TransactionRecord.find({ appUserId }).lean();
    if (!transactionRecords) {
      throw new CustomException('No transaction records found for this user.');
    }
    return transactionRecords;
  }
}
