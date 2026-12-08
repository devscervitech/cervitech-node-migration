import { createHash } from 'crypto';
import { NextFunction, Request, Response } from 'express';
import AuthRateLimitBucket from '../models/AuthRateLimitBucket';
import { logger } from '../utils/logger';

/**
 * Counts one request in a fixed-window bucket shared by every API instance.
 * The stored key is a SHA-256 hash, so it never contains a client address or
 * email address. Returns true when the request may continue; otherwise it has
 * already answered 429 (limit exceeded, with Retry-After) or 503 (counter
 * storage unavailable: fail closed).
 */
async function consumeAuthBucket(
  bucketName: string,
  identity: string,
  limit: number,
  windowMs: number,
  res: Response
): Promise<boolean> {
  const now = Date.now();
  const windowStart = Math.floor(now / windowMs) * windowMs;
  const windowEnd = windowStart + windowMs;
  const bucketKey = createHash('sha256')
    .update(`${bucketName}:${identity}:${windowStart}`)
    .digest('hex');
  const filter = { bucketKey };
  const upsert = () =>
    AuthRateLimitBucket.findOneAndUpdate(
      filter,
      {
        $inc: { count: 1 },
        $setOnInsert: { expiresAt: new Date(windowEnd + windowMs) },
      },
      { upsert: true, new: true }
    ).lean();

  try {
    let bucket;
    try {
      bucket = await upsert();
    } catch (error: unknown) {
      if ((error as { code?: number })?.code !== 11000) throw error;
      bucket = await AuthRateLimitBucket.findOneAndUpdate(
        filter,
        { $inc: { count: 1 } },
        { new: true }
      ).lean();
    }

    const count = (bucket as { count?: unknown } | null)?.count;
    if (typeof count !== 'number' || !Number.isInteger(count)) {
      throw new Error('Rate-limit bucket was not updated');
    }

    if (count > limit) {
      res.setHeader('Retry-After', String(Math.max(1, Math.ceil((windowEnd - now) / 1000))));
      res.status(429).json({
        success: false,
        message: 'Too many requests. Please try again later.',
      });
      return false;
    }

    return true;
  } catch (error: unknown) {
    logger.error('Authentication rate-limit storage unavailable.', {
      bucketName,
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    res.status(503).json({
      success: false,
      message: 'Authentication service temporarily unavailable.',
    });
    return false;
  }
}

export function authRateLimit(bucketName: string, limit: number, windowMs: number) {
  return async function authRateLimitMiddleware(
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    if (await consumeAuthBucket(bucketName, clientIp, limit, windowMs, res)) {
      next();
    }
  };
}

/**
 * SEC-03 per-address limit on public password-reset requests. One bucket is
 * shared by the app-user and back-office reset routes, because both send to
 * the same mailbox.
 */
export const RESET_REQUEST_ADDRESS_LIMIT = {
  bucketName: 'reset-request-address',
  limit: 10,
  windowMs: 60 * 60 * 1000,
} as const;

/**
 * Counts a public reset request against its target address (trimmed and
 * lowercased), whether or not an account exists, so the response never
 * depends on account state. Call it after request validation and before any
 * account lookup. Returns true when the request may continue; otherwise it has
 * already answered 429 with Retry-After, or 503 if the counter store failed.
 */
export async function enforceResetRequestAddressLimit(
  res: Response,
  email: string
): Promise<boolean> {
  const addressHash = createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
  const { bucketName, limit, windowMs } = RESET_REQUEST_ADDRESS_LIMIT;
  return consumeAuthBucket(bucketName, `address:${addressHash}`, limit, windowMs, res);
}
