/**
 * Terminal-safe rendering of stored accessLevel values for operational output.
 *
 * Before back-office signup required an administrator, accessLevel was free
 * text chosen by whoever created the account. Stored values can therefore hold
 * control characters, terminal escape sequences or personal data. Only values
 * made of a short, conservative set of characters are shown, as a JSON string
 * so that surrounding whitespace is visible and the exact key can be copied
 * into BACKOFFICE_ACCESS_LEVEL_MAP. Anything else is withheld; review those
 * records directly in the database under an approved procedure.
 */

const DISPLAYABLE_ACCESS_LEVEL = /^[A-Za-z0-9 _.-]{1,40}$/;

export function formatAccessLevelForDisplay(value: unknown): string {
  if (value === null || value === undefined) return '<missing>';
  if (typeof value !== 'string') return `<withheld non-string value (${typeof value})>`;
  if (value.length === 0) return '<empty string>';
  if (!DISPLAYABLE_ACCESS_LEVEL.test(value)) {
    return `<withheld ${value.length}-character value outside A-Z a-z 0-9 space _ . ->`;
  }
  return JSON.stringify(value);
}
