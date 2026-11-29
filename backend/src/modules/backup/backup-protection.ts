import { recoveryPointTime } from './backup-manifest';

/** Age at which the RPO state moves from Healthy to Warning (#2115). */
export const RPO_WARNING_MINUTES = 45;
/** Age at which the RPO state becomes an RPO breach (#2115). */
export const RPO_BREACH_MINUTES = 60;

export type RpoState = 'healthy' | 'warning' | 'breach' | 'unknown';

export interface RpoStatus {
  state: RpoState;
  /** Whole minutes since the newest Verified Backup's Recovery point. Null when unknown. */
  ageMinutes: number | null;
  /** The Recovery point the RPO is measured from. Null when no Verified Backup exists. */
  recoveryPoint: string | null;
}

const MINUTE_MS = 60_000;

/**
 * Pure: the RPO state from the newest Verified Backup's Recovery point, read on
 * the backend's clock (the same clock the lockout rules use). A missing
 * Verified Backup, or a Recovery point in the future, gives "unknown", because
 * no age can be established from it.
 */
export function computeRpo(newestVerifiedRecoveryPoint: string | null, now: Date): RpoStatus {
  if (newestVerifiedRecoveryPoint === null) {
    return { state: 'unknown', ageMinutes: null, recoveryPoint: null };
  }
  const ageMs = now.getTime() - recoveryPointTime(newestVerifiedRecoveryPoint).getTime();
  if (!Number.isFinite(ageMs) || ageMs < 0) {
    return { state: 'unknown', ageMinutes: null, recoveryPoint: newestVerifiedRecoveryPoint };
  }
  const ageMinutes = Math.floor(ageMs / MINUTE_MS);
  let state: RpoState;
  if (ageMs < RPO_WARNING_MINUTES * MINUTE_MS) state = 'healthy';
  else if (ageMs < RPO_BREACH_MINUTES * MINUTE_MS) state = 'warning';
  else state = 'breach';
  return { state, ageMinutes, recoveryPoint: newestVerifiedRecoveryPoint };
}
