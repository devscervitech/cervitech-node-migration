import Joi from 'joi';
import { MAX_TIME_ZONE_LENGTH, isIanaTimeZone } from '../../utils/timezone';

const timezone = Joi.string()
  .max(MAX_TIME_ZONE_LENGTH)
  .custom((value, helpers) => (isIanaTimeZone(value) ? value : helpers.error('timezone.iana')), 'IANA time zone')
  .messages({ 'timezone.iana': '"timezone" must be an IANA time zone, such as "Africa/Lagos"' })
  .description('IANA time zone, such as "Africa/Lagos". Required when enabled is true.')
  .example('Africa/Lagos');

// Body for PUT /users/me/posture-monitoring. Turning monitoring on needs the
// user's time zone, because wake requests are limited to their local daytime.
// Turning it off needs nothing else; a time zone sent with it is validated and
// stored. Unknown keys are rejected.
export const postureMonitoringSchema = Joi.object({
  enabled: Joi.boolean()
    .strict()
    .required()
    .description('Consent to hourly background posture sampling while the app is closed.'),
  timezone,
})
  .custom((value, helpers) =>
    value.enabled === true && value.timezone === undefined ? helpers.error('timezone.required') : value
  )
  .messages({ 'timezone.required': '"timezone" is required when "enabled" is true' })
  .required();
