import { HashUtil } from './hash';

// A fixed cost-10 hash (the same cost HashUtil.hash uses) for timing work when
// no account password can be checked. Its plaintext is not an account
// credential and is never used to authorize anything.
const DUMMY_LOGIN_HASH = '$2b$10$LFcHe3StlCGsZ1kKq76h4OWbEcVTOwdPouSgHW7jpRjVcs2iRHzC2';
const DUMMY_LOGIN_VALUE = 'cervitech-dummy-login-no-account';

/** Remove all whitespace so accidental spaces never change a password. */
export function normalizePassword(password: string): string {
  return password.replace(/\s/g, '');
}

/**
 * Performs the same number of bcrypt comparisons that a FAILED
 * verifyPasswordInput(password, hash, legacyInput) performs, against a fixed
 * dummy hash, so an unknown or unusable account takes as long to reject as a
 * wrong password. Always resolves; never authorizes anything.
 */
export async function performDummyPasswordVerification(
  password: string,
  legacyInput: string = password
): Promise<void> {
  const normalizedPassword = normalizePassword(password);
  if (!normalizedPassword) return;
  const compareCount = legacyInput !== normalizedPassword ? 2 : 1;
  for (let attempt = 0; attempt < compareCount; attempt += 1) {
    await HashUtil.compare(DUMMY_LOGIN_VALUE, DUMMY_LOGIN_HASH);
  }
}

/**
 * Compare against the normalized password first. If an existing hash was
 * created before whitespace normalization, allow the exact legacy value once
 * so the caller can replace that hash with the normalized one after login.
 */
export async function verifyPasswordInput(
  password: string,
  hash: string,
  legacyInput: string = password
) {
  const normalizedPassword = normalizePassword(password);
  if (!normalizedPassword) {
    return { isValid: false, normalizedPassword, needsRehash: false };
  }

  if (await HashUtil.compare(normalizedPassword, hash)) {
    return { isValid: true, normalizedPassword, needsRehash: false };
  }

  if (legacyInput !== normalizedPassword && (await HashUtil.compare(legacyInput, hash))) {
    return { isValid: true, normalizedPassword, needsRehash: true };
  }

  return { isValid: false, normalizedPassword, needsRehash: false };
}
