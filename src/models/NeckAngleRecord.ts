import { Schema, Document } from 'mongoose';
import mongoose from 'mongoose';

/**
 * What the phone was doing while the reading was sampled, as classified by the
 * app (NECK-01). Stored as received; nothing filters on it yet.
 */
export const NECK_ANGLE_CONTEXTS = [
  'in-use',
  'in-motion',
  'static',
  'flat',
  'upside-down',
  'unknown',
] as const;
export type NeckAngleContext = (typeof NECK_ANGLE_CONTEXTS)[number];

/** Longest accepted clientRecordId. The app's IDs are well under this. */
export const CLIENT_RECORD_ID_MAX_LENGTH = 128;

/**
 * Name of the unique index that makes POST /neck-angle/records/batch
 * idempotent. Duplicate-key errors are matched against this name, so a
 * duplicate on any other index is never mistaken for a retried reading.
 */
export const CLIENT_RECORD_ID_INDEX_NAME = 'appUserId_clientRecordId_unique';

export interface INeckAngleRecord extends Document {
  appUserId: string;
  angle: number;
  craniumVertebralAngle: number;
  dateTimeRecorded: Date;
  counter: number;
  /** Client-generated idempotency key, unique per appUserId. Absent on legacy records. */
  clientRecordId?: string;
  /** Absent on legacy records and on readings from older app builds. */
  context?: NeckAngleContext;
}

// Shared with AppUser.neckAngleRecords (the embedded copy). Declare no indexes
// on this schema: Mongoose copies a sub-schema's indexes onto every parent that
// embeds it, which would build them on the appusers collection as well.
export const NeckAngleRecordSchema = new Schema<INeckAngleRecord>({
  appUserId: { type: String, ref: 'AppUser', required: true },
  angle: { type: Number, required: true },
  craniumVertebralAngle: { type: Number, required: true },
  dateTimeRecorded: { type: Date, required: true },
  counter: { type: Number, required: true },
  // Opaque: no trim, lowercase or other normalization, so a retry matches the
  // original byte for byte.
  clientRecordId: { type: String },
  // No default: absence means the client did not send one.
  context: { type: String, enum: NECK_ANGLE_CONTEXTS },
});

// The standalone neckanglerecords collection gets its own copy of the schema so
// the idempotency index below stays off the embedded AppUser copy.
const StandaloneNeckAngleRecordSchema = NeckAngleRecordSchema.clone();

/**
 * NECK-01: one stored reading per (appUserId, clientRecordId). The partial
 * filter indexes only documents whose clientRecordId is a string, so legacy
 * records (field absent) and older clients that send none are not indexed and
 * never collide with each other. Built at startup by src/server.ts.
 */
export const CLIENT_RECORD_ID_INDEX = {
  keys: { appUserId: 1, clientRecordId: 1 },
  options: {
    name: CLIENT_RECORD_ID_INDEX_NAME,
    unique: true,
    partialFilterExpression: { clientRecordId: { $type: 'string' } },
  },
} as const;

StandaloneNeckAngleRecordSchema.index(
  { ...CLIENT_RECORD_ID_INDEX.keys },
  {
    ...CLIENT_RECORD_ID_INDEX.options,
    partialFilterExpression: { clientRecordId: { $type: 'string' } },
  }
);

export const NeckAngleRecordModel = mongoose.model<INeckAngleRecord>(
  'NeckAngleRecord',
  StandaloneNeckAngleRecordSchema
);
