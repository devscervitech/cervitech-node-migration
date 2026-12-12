import AppUser from '../../models/AppUser';

export interface PostureMonitoringUpdate {
  enabled: boolean;
  /** Already validated as an IANA time zone. Omitted: the stored value is kept. */
  timezone?: string;
}

export interface PostureMonitoringPreferences {
  postureMonitoringEnabled: boolean;
  timezone: string | null;
}

type StoredPreferences = { postureMonitoringEnabled?: boolean; timezone?: string };

/** Unset or legacy values read as off / no time zone. */
function toPreferences(user: StoredPreferences): PostureMonitoringPreferences {
  return {
    postureMonitoringEnabled: user.postureMonitoringEnabled === true,
    timezone: typeof user.timezone === 'string' ? user.timezone : null,
  };
}

/**
 * PUSH-01: the stored consent and time zone, so the app can restore its
 * setting after a reinstall or on a new device. Returns null for a missing or
 * soft-deleted account.
 */
export async function getPostureMonitoring(userId: string): Promise<PostureMonitoringPreferences | null> {
  const user = await AppUser.findOne({ _id: userId, deleted: { $ne: true } })
    .select('postureMonitoringEnabled timezone')
    .lean<StoredPreferences>();
  return user ? toPreferences(user) : null;
}

/**
 * PUSH-01: stores the user's consent to background posture sampling and their
 * time zone. Disabling takes effect for the next wake run: the wake job only
 * selects users with postureMonitoringEnabled true, and re-checks it in the
 * same atomic update that claims a slot. Returns null for a missing or
 * soft-deleted account.
 */
export async function updatePostureMonitoring(
  userId: string,
  update: PostureMonitoringUpdate
): Promise<PostureMonitoringPreferences | null> {
  const $set: Record<string, unknown> = { postureMonitoringEnabled: update.enabled };
  if (update.timezone !== undefined) $set.timezone = update.timezone;

  const user = await AppUser.findOneAndUpdate(
    { _id: userId, deleted: { $ne: true } },
    { $set },
    { new: true }
  )
    .select('postureMonitoringEnabled timezone')
    .lean<StoredPreferences>();

  return user ? toPreferences(user) : null;
}
