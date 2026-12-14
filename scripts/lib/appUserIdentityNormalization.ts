/**
 * B17: planning, index checks and conditional writes for the AppUser
 * username/email normalization migration (scripts/migrate-app-user-identities.ts).
 *
 * Everything here works on plain rows and a minimal collection interface, so
 * the rules can be tested without a database.
 *
 * Output rule: nothing in this module returns or prints a username, an email
 * address, an account id, a raw MongoDB error or a duplicate-key `keyValue`.
 * Reports are counts only.
 *
 * Why the raw collection: the AppUser model trims and lowercases `username`
 * and `email`, and Mongoose applies those setters to query filters as well as
 * writes. A Mongoose filter on a legacy value such as "Peter " is rewritten to
 * "peter" and can never match the stored row. The migration therefore reads
 * and writes through the driver collection, which applies no setters.
 */

import { signupSchema } from '../../src/validation/schemas/auth.schema';

export const IDENTITY_FIELDS = ['username', 'email'] as const;
export type IdentityField = (typeof IDENTITY_FIELDS)[number];

export interface IdentityRow {
  _id: unknown;
  username?: unknown;
  email?: unknown;
  deleted?: unknown;
}

export interface FieldStats {
  alreadyNormalized: number;
  needsTrimOnly: number;
  needsLowercaseOnly: number;
  needsTrimAndLowercase: number;
  missing: number;
  nonString: number;
  emptyAfterTrim: number;
  /** Username only: normalized value fails the signup rule (3-50 letters and digits). */
  invalidAfterNormalization: number;
  /** Normalized values shared by more than one account (deleted accounts included). */
  collisionGroups: number;
  /** Accounts that belong to one of those groups. */
  accountsInCollisions: number;
}

export interface IdentityChange {
  id: unknown;
  field: IdentityField;
  /** The exact stored value; the write is conditional on it. */
  from: string;
  to: string;
}

export interface IdentityPlan {
  total: number;
  deleted: number;
  fields: Record<IdentityField, FieldStats>;
  /** Accounts whose normalized username equals a different account's normalized email. */
  usernamesMatchingAnotherAccountsEmail: number;
  changes: IdentityChange[];
}

/** The same transformation as the AppUser model's `trim` and `lowercase` setters. */
export function normalizeIdentityValue(value: string): string {
  return value.trim().toLowerCase();
}

const usernameRule = signupSchema.extract('username');

/** True when an already-normalized username satisfies the signup rule. */
export function isValidNormalizedUsername(normalized: string): boolean {
  const { error, value } = usernameRule.validate(normalized);
  return error === undefined && value === normalized;
}

function emptyStats(): FieldStats {
  return {
    alreadyNormalized: 0,
    needsTrimOnly: 0,
    needsLowercaseOnly: 0,
    needsTrimAndLowercase: 0,
    missing: 0,
    nonString: 0,
    emptyAfterTrim: 0,
    invalidAfterNormalization: 0,
    collisionGroups: 0,
    accountsInCollisions: 0,
  };
}

function idKey(id: unknown): string {
  return String(id);
}

/**
 * Scans every row (deleted ones included: the unique indexes cover them too)
 * and builds the counts and the list of field updates. Pure: no I/O.
 */
export function buildIdentityPlan(rows: readonly IdentityRow[]): IdentityPlan {
  const fields = { username: emptyStats(), email: emptyStats() };
  const changes: IdentityChange[] = [];
  const groups: Record<IdentityField, Map<string, string[]>> = {
    username: new Map(),
    email: new Map(),
  };
  let deleted = 0;

  for (const row of rows) {
    if (row.deleted === true) deleted++;
    const id = idKey(row._id);

    for (const field of IDENTITY_FIELDS) {
      const stats = fields[field];
      const value = row[field];

      if (value === undefined || value === null) {
        stats.missing++;
        continue;
      }
      if (typeof value !== 'string') {
        stats.nonString++;
        continue;
      }

      const normalized = normalizeIdentityValue(value);
      if (normalized === '') {
        stats.emptyAfterTrim++;
        continue;
      }

      const members = groups[field].get(normalized);
      if (members) members.push(id);
      else groups[field].set(normalized, [id]);

      if (field === 'username' && !isValidNormalizedUsername(normalized)) {
        stats.invalidAfterNormalization++;
      }

      if (normalized === value) {
        stats.alreadyNormalized++;
        continue;
      }

      const trimmed = value.trim();
      const needsTrim = trimmed !== value;
      const needsLowercase = trimmed.toLowerCase() !== trimmed;
      if (needsTrim && needsLowercase) stats.needsTrimAndLowercase++;
      else if (needsTrim) stats.needsTrimOnly++;
      else stats.needsLowercaseOnly++;

      changes.push({ id: row._id, field, from: value, to: normalized });
    }
  }

  for (const field of IDENTITY_FIELDS) {
    for (const members of groups[field].values()) {
      if (members.length > 1) {
        fields[field].collisionGroups++;
        fields[field].accountsInCollisions += members.length;
      }
    }
  }

  // Login matches `{ $or: [{ email: x }, { username: x }] }`, so a username
  // equal to a different account's email makes that identifier ambiguous.
  let usernamesMatchingAnotherAccountsEmail = 0;
  for (const [normalized, usernameOwners] of groups.username) {
    const emailOwners = groups.email.get(normalized);
    if (!emailOwners) continue;
    for (const owner of usernameOwners) {
      if (emailOwners.some((emailOwner) => emailOwner !== owner)) {
        usernamesMatchingAnotherAccountsEmail++;
      }
    }
  }

  return {
    total: rows.length,
    deleted,
    fields,
    usernamesMatchingAnotherAccountsEmail,
    changes,
  };
}

/** Counts-only reasons that make applying unsafe. Empty means the data is safe to normalize. */
export function planBlockers(plan: IdentityPlan): string[] {
  const reasons: string[] = [];
  for (const field of IDENTITY_FIELDS) {
    const s = plan.fields[field];
    if (s.collisionGroups > 0) {
      reasons.push(
        `${field} collisions after normalization: ${s.collisionGroups} group(s), ${s.accountsInCollisions} account(s)`
      );
    }
    if (s.missing > 0) reasons.push(`${field} missing: ${s.missing} account(s)`);
    if (s.nonString > 0) reasons.push(`${field} not a string: ${s.nonString} account(s)`);
    if (s.emptyAfterTrim > 0) reasons.push(`${field} empty after trimming: ${s.emptyAfterTrim} account(s)`);
    if (s.invalidAfterNormalization > 0) {
      reasons.push(`${field} invalid after normalization: ${s.invalidAfterNormalization} account(s)`);
    }
  }
  if (plan.usernamesMatchingAnotherAccountsEmail > 0) {
    reasons.push(
      `usernames equal to another account's email: ${plan.usernamesMatchingAnotherAccountsEmail} account(s)`
    );
  }
  return reasons;
}

// ---------------------------------------------------------------------------
// Unique index checks (read-only: nothing here creates, drops or rebuilds)
// ---------------------------------------------------------------------------

export interface IndexInfo {
  name?: string;
  key?: Record<string, unknown>;
  unique?: boolean;
  sparse?: boolean;
  partialFilterExpression?: unknown;
  collation?: { locale?: string } | null;
}

export type IndexStatus = 'ok' | 'missing' | 'not-unique' | 'non-standard';

export interface IndexAssessment {
  status: IndexStatus;
  /** Indexes that include the field with a different key pattern (compound, descending, text...). */
  otherIndexesOnField: number;
}

function isExactAscendingKey(key: Record<string, unknown> | undefined, field: string): boolean {
  if (!key) return false;
  const entries = Object.entries(key);
  return entries.length === 1 && entries[0][0] === field && entries[0][1] === 1;
}

function isStandardUnique(index: IndexInfo): boolean {
  const simpleCollation = index.collation == null || index.collation.locale === 'simple';
  return (
    index.unique === true &&
    index.sparse !== true &&
    index.partialFilterExpression == null &&
    simpleCollation
  );
}

/**
 * Expects a plain unique ascending index on each field, as `unique: true` on
 * the schema declares. A partial, sparse or collated unique index enforces
 * something different and is reported for operator review.
 */
export function assessIdentityIndexes(indexes: readonly IndexInfo[]): Record<IdentityField, IndexAssessment> {
  const result = {} as Record<IdentityField, IndexAssessment>;
  for (const field of IDENTITY_FIELDS) {
    const exact = indexes.filter((index) => isExactAscendingKey(index.key, field));
    const otherIndexesOnField = indexes.filter(
      (index) => !isExactAscendingKey(index.key, field) && index.key != null && field in index.key
    ).length;

    let status: IndexStatus;
    if (exact.some(isStandardUnique)) status = 'ok';
    else if (exact.some((index) => index.unique === true)) status = 'non-standard';
    else if (exact.length > 0) status = 'not-unique';
    else status = 'missing';

    result[field] = { status, otherIndexesOnField };
  }
  return result;
}

const INDEX_STATUS_TEXT: Record<IndexStatus, string> = {
  ok: 'ok (unique, ascending, no partial filter or collation)',
  missing: 'MISSING (no index on this field alone)',
  'not-unique': 'NOT UNIQUE (index exists but does not enforce uniqueness)',
  'non-standard': 'NON-STANDARD (unique but partial, sparse or collated)',
};

/** Index problems that require an operator decision before applying. */
export function indexBlockers(assessment: Record<IdentityField, IndexAssessment>): string[] {
  return IDENTITY_FIELDS.filter((field) => assessment[field].status !== 'ok').map(
    (field) => `${field} unique index: ${INDEX_STATUS_TEXT[assessment[field].status]}`
  );
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

/** Counts-only report lines. Never includes a stored value or an account id. */
export function formatIdentityReport(
  plan: IdentityPlan,
  assessment: Record<IdentityField, IndexAssessment>
): string[] {
  const lines = [
    `AppUser records scanned (deleted accounts included): ${plan.total} (deleted: ${plan.deleted})`,
  ];
  for (const field of IDENTITY_FIELDS) {
    const s = plan.fields[field];
    lines.push(
      `${field}:`,
      `  already normalized: ${s.alreadyNormalized}`,
      `  needs trim only: ${s.needsTrimOnly}`,
      `  needs lowercase only: ${s.needsLowercaseOnly}`,
      `  needs trim and lowercase: ${s.needsTrimAndLowercase}`,
      `  missing: ${s.missing}`,
      `  not a string: ${s.nonString}`,
      `  empty after trimming: ${s.emptyAfterTrim}`
    );
    if (field === 'username') {
      lines.push(
        `  invalid after normalization (signup rule: 3-50 letters and digits): ${s.invalidAfterNormalization}`
      );
    }
    lines.push(
      `  collision groups after normalization: ${s.collisionGroups} (accounts involved: ${s.accountsInCollisions})`
    );
  }
  lines.push(
    `Usernames equal to another account's email after normalization: ${plan.usernamesMatchingAnotherAccountsEmail}`,
    'Unique indexes (read-only check; nothing is created, dropped or rebuilt):'
  );
  for (const field of IDENTITY_FIELDS) {
    lines.push(`  ${field}: ${INDEX_STATUS_TEXT[assessment[field].status]}`);
    if (assessment[field].otherIndexesOnField > 0) {
      lines.push(
        `    other indexes that include ${field}: ${assessment[field].otherIndexesOnField} (operator review; not changed)`
      );
    }
  }
  const byField = (field: IdentityField) => plan.changes.filter((c) => c.field === field).length;
  lines.push(
    `Planned field updates: ${plan.changes.length} (username: ${byField('username')}, email: ${byField('email')})`
  );
  return lines;
}

// ---------------------------------------------------------------------------
// Database access through a minimal driver-collection interface
// ---------------------------------------------------------------------------

export interface IdentityCollection {
  find(
    filter: Record<string, never>,
    options: { projection: Record<string, 1> }
  ): { toArray(): Promise<IdentityRow[]> };
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>
  ): Promise<{ matchedCount: number; modifiedCount: number }>;
  indexes(): Promise<IndexInfo[]>;
}

/** Reads every AppUser row, deleted ones included, with only the fields the plan needs. */
export async function readIdentityRows(collection: IdentityCollection): Promise<IdentityRow[]> {
  return collection.find({}, { projection: { _id: 1, username: 1, email: 1, deleted: 1 } }).toArray();
}

const NAMESPACE_NOT_FOUND = 26;

/** Lists the collection's indexes; a collection that does not exist has none. */
export async function readIndexes(collection: IdentityCollection): Promise<IndexInfo[]> {
  try {
    return await collection.indexes();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === NAMESPACE_NOT_FOUND) return [];
    throw error;
  }
}

export interface ApplyResult {
  attempted: number;
  modified: number;
  /** The row no longer held the planned old value (changed since the scan). */
  concurrentChanges: number;
  duplicateKeyFailures: number;
  otherFailures: number;
}

function isDuplicateKeyError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 11000 || code === 11001;
}

/**
 * Writes each change with a filter on `_id` AND the exact old value, so a row
 * changed since the scan is skipped instead of overwritten. Failures are
 * counted, never rethrown or logged: duplicate-key errors carry the colliding
 * value in their message and `keyValue`.
 */
export async function applyIdentityChanges(
  collection: IdentityCollection,
  changes: readonly IdentityChange[]
): Promise<ApplyResult> {
  const result: ApplyResult = {
    attempted: 0,
    modified: 0,
    concurrentChanges: 0,
    duplicateKeyFailures: 0,
    otherFailures: 0,
  };
  for (const change of changes) {
    result.attempted++;
    try {
      const outcome = await collection.updateOne(
        { _id: change.id, [change.field]: change.from },
        { $set: { [change.field]: change.to } }
      );
      if (outcome.matchedCount === 0) result.concurrentChanges++;
      else result.modified += outcome.modifiedCount;
    } catch (error) {
      if (isDuplicateKeyError(error)) result.duplicateKeyFailures++;
      else result.otherFailures++;
    }
  }
  return result;
}
