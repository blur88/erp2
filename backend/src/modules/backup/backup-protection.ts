import { recoveryPointTime } from './backup-manifest';

/** The daily RPO target: the newest Verified Backup should be younger than this (#2115). */
export const RPO_TARGET_HOURS = 24;

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

/**
 * Recent: the newest Verified Backup is under 24 hours old. Overdue: it is 24 hours or older (the RPO target is
 * breached). No Verified Backup: storage is readable but holds none. Unknown: storage cannot be read, or no age
 * can be established (for example a Recovery point in the future).
 */
export type RpoState = 'recent' | 'overdue' | 'none' | 'unknown';

export interface RpoStatus {
  state: RpoState;
  /** Whole minutes since the newest Verified Backup's Recovery point. Null when unknown or none. */
  ageMinutes: number | null;
  /** The Recovery point the status is measured from. Null when no Verified Backup is known. */
  recoveryPoint: string | null;
}

export interface RpoInput {
  /** Whether Backup storage could be read. An unreadable store gives "unknown", never "none". */
  storageReadable: boolean;
  /** The newest Verified Backup's Recovery point, or null when storage holds none. */
  newestVerifiedRecoveryPoint: string | null;
  /** The backend's clock, the same clock the lockout rules use. */
  now: Date;
}

/** Pure: the RPO status from the newest Verified Backup, against the 24-hour target (#2115). */
export function computeRpo({
  storageReadable,
  newestVerifiedRecoveryPoint,
  now,
}: RpoInput): RpoStatus {
  if (!storageReadable)
    return { state: 'unknown', ageMinutes: null, recoveryPoint: null };
  if (newestVerifiedRecoveryPoint === null)
    return { state: 'none', ageMinutes: null, recoveryPoint: null };

  const ageMs =
    now.getTime() - recoveryPointTime(newestVerifiedRecoveryPoint).getTime();
  if (!Number.isFinite(ageMs) || ageMs < 0) {
    return {
      state: 'unknown',
      ageMinutes: null,
      recoveryPoint: newestVerifiedRecoveryPoint,
    };
  }
  const state: RpoState =
    ageMs < RPO_TARGET_HOURS * HOUR_MS ? 'recent' : 'overdue';
  return {
    state,
    ageMinutes: Math.floor(ageMs / MINUTE_MS),
    recoveryPoint: newestVerifiedRecoveryPoint,
  };
}
