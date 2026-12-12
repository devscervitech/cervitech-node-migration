import Joi from 'joi';
import { CLIENT_RECORD_ID_MAX_LENGTH, NECK_ANGLE_CONTEXTS } from '../../models/NeckAngleRecord';

// Request body for POST /neck-angle/records/batch. Unknown keys are allowed at
// both levels because older app builds send extra fields the service ignores.
// appUserId is accepted but never trusted: the controller replaces it with the
// authenticated user's ID. No limit on the number of records here (SEC-22).
export const neckAngleRecordSchema = Joi.object({
  appUserId: Joi.any().description('Ignored; the record is stored for the authenticated user.'),
  angle: Joi.number().required(),
  dateTimeRecorded: Joi.date().required(),
  clientRecordId: Joi.string()
    .min(1)
    .max(CLIENT_RECORD_ID_MAX_LENGTH)
    .description(
      'Client-generated ID for this reading, reused on every retry. A record whose ID is already stored for the authenticated user is skipped and the request still succeeds. Compared exactly; not trimmed or case-folded.'
    ),
  context: Joi.string()
    .valid(...NECK_ANGLE_CONTEXTS)
    .description('What the phone was doing during the sample. Stored only; not used in averages.'),
})
  .unknown(true);

export const neckAngleBatchSchema = Joi.object({
  appUserId: Joi.any().description('Ignored; records are stored for the authenticated user.'),
  neckAngleRecords: Joi.array().items(neckAngleRecordSchema).min(1).required(),
})
  .unknown(true)
  .required();
