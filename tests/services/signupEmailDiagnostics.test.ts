// EMAIL-02: a welcome-email failure during signup must log its actual cause.
// The old code logged `mailResp`, which is always undefined in the catch branch
// (the throwing assignment never completes), so every failure looked identical
// and could not be diagnosed from logs. The send staying non-fatal is correct.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/utils/EmailService/emailutils', () => ({
  EmailUtils: { sendSignupEmail: vi.fn() },
  EmailConfigurationError: class EmailConfigurationError extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'EmailConfigurationError';
    }
  },
}));

import AppUser from '../../src/models/AppUser';
import { AuthService } from '../../src/services/auth.service';
import { HashUtil } from '../../src/utils/hash';
import { EmailUtils, EmailConfigurationError } from '../../src/utils/EmailService/emailutils';
import { logger } from '../../src/utils/logger';
import { MOBILE_CHANNEL } from '../../src/enums/mobileChannel';

const VALID_SIGNUP = {
  email: 'ada@example.com',
  username: 'ada123',
  firstName: 'Ada',
  lastName: 'Lovelace',
  password: 'Strong Pass1!',
  confirmPassword: 'Strong Pass1!',
  mobileChannel: MOBILE_CHANNEL.WEB,
};

afterEach(() => vi.restoreAllMocks());

/** Make account creation succeed without a database so signup reaches the email step. */
function stubAccountCreation() {
  vi.spyOn(AppUser, 'findOne').mockImplementation((async () => null) as any);
  vi.spyOn(AppUser, 'create').mockImplementation(
    (async () => ({ toObject: () => ({ email: 'ada@example.com' }) })) as any
  );
  vi.spyOn(HashUtil, 'hash').mockResolvedValue('password-hash');
}

describe('signup welcome-email failure diagnostics', () => {
  it('logs the caught error name and message, and no undefined mailResp', async () => {
    stubAccountCreation();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.mocked(EmailUtils.sendSignupEmail).mockRejectedValueOnce(
      new EmailConfigurationError('Email delivery is not configured: ACS_CONNECTION_STRING is not set.')
    );

    const result = await AuthService.signup(VALID_SIGNUP);

    // Mail failure stays non-fatal to signup.
    expect(result.success).toBe(true);

    expect(warn).toHaveBeenCalledTimes(1);
    const [message, meta] = warn.mock.calls[0] as [string, Record<string, unknown>];
    expect(message).toBe('Signup email failed');
    expect(meta).toMatchObject({
      errorName: 'EmailConfigurationError',
      errorMessage: 'Email delivery is not configured: ACS_CONNECTION_STRING is not set.',
    });
    expect(meta).not.toHaveProperty('mailResp');
  });

  it('falls back to UnknownError and a stringified value for a non-Error throwable', async () => {
    stubAccountCreation();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.mocked(EmailUtils.sendSignupEmail).mockRejectedValueOnce('socket hang up');

    const result = await AuthService.signup(VALID_SIGNUP);

    expect(result.success).toBe(true);
    const [, meta] = warn.mock.calls[0] as [string, Record<string, unknown>];
    expect(meta).toMatchObject({ errorName: 'UnknownError', errorMessage: 'socket hang up' });
  });

  it('does not warn when the welcome email sends', async () => {
    stubAccountCreation();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.mocked(EmailUtils.sendSignupEmail).mockResolvedValueOnce({} as any);

    const result = await AuthService.signup(VALID_SIGNUP);

    expect(result.success).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });
});
