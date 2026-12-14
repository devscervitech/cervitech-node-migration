/**
 * Android notification channels the app defines (PUSH-01). Without a channel,
 * Android files a push under Firebase's "Miscellaneous" fallback channel.
 */
export const PUSH_CHANNELS = {
  /** Posture alerts and goal reports. Importance HIGH on the device. */
  POSTURE_ALERTS: 'posture-alerts',
  /** Scheduled nudges (set a goal, check in). Importance DEFAULT on the device. */
  REMINDERS: 'reminders',
} as const;
export type PushChannelId = (typeof PUSH_CHANNELS)[keyof typeof PUSH_CHANNELS];

/**
 * A visible notification: Expo sends it as a Notification Message, which
 * Android displays and which does not run the app's JavaScript.
 */
export interface PushNotificationModelDTO {
  to: string;
  title: string;
  body: string;
  /** Required so every visible send names its category explicitly. */
  channelId: PushChannelId;
  data?: Record<string, unknown>;
}

/** The only data-only push type the backend sends. */
export const POSTURE_SAMPLE_REQUEST_TYPE = 'posture-sample-request';

/**
 * A headless (data-only) push that wakes the app to take a posture reading.
 * Deliberately has no presentation fields: any of title, subtitle, body, icon,
 * sound or channelId would turn it into a Notification Message, and the app's
 * background task would not run.
 */
export interface DataOnlyPushDTO {
  to: string;
  data: { type: typeof POSTURE_SAMPLE_REQUEST_TYPE };
}
