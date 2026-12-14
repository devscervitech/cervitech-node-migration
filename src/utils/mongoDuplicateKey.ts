const DUPLICATE_KEY_ERROR_CODE = 11000;

/**
 * True only for a MongoDB duplicate-key error raised by the named unique
 * index. Duplicates on any other index, and every other database error,
 * return false so callers still treat them as failures.
 *
 * The index is identified by the name in the server message ("... index:
 * <name> dup key: ..."); when the message names no index, by an exact match
 * of the error's key pattern against `keys`.
 */
export function isDuplicateKeyErrorForIndex(
  error: unknown,
  indexName: string,
  keys: readonly string[]
): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, message, keyPattern } = error as {
    code?: unknown;
    message?: unknown;
    keyPattern?: unknown;
  };
  if (code !== DUPLICATE_KEY_ERROR_CODE) return false;

  const named = typeof message === 'string' ? /\bindex: (\S+) dup key\b/.exec(message)?.[1] : undefined;
  if (named !== undefined) return named === indexName;

  if (typeof keyPattern !== 'object' || keyPattern === null) return false;
  const actual = Object.keys(keyPattern).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, i) => key === expected[i]);
}
