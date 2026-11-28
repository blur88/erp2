import { recoveryPointTime } from './backup-manifest';

export interface RetentionCandidate {
  recoveryPoint: string;
  /** True when the Backup is a Verified Backup (complete, read back, Release known). */
  verified: boolean;
}

export interface RetentionPolicy {
  now: Date;
  windowHours: number;
  dailyCount: number;
  weeklyCount: number;
  monthlyCount: number;
}

export interface RetentionSelection {
  keep: string[];
  expire: string[];
}

const HOUR_MS = 60 * 60 * 1000;

/** ISO week of a recovery point, keyed by the UTC Monday that starts it. */
const weekKey = (recoveryPoint: string): string => {
  const date = recoveryPointTime(recoveryPoint);
  const daysSinceMonday = (date.getUTCDay() + 6) % 7;
  return new Date(date.getTime() - daysSinceMonday * 24 * HOUR_MS).toISOString().slice(0, 10);
};

/** UTC calendar month of a recovery point, as YYYY-MM. */
const monthKey = (recoveryPoint: string): string => dayKey(recoveryPoint).slice(0, 7);

/** UTC calendar day of a recovery point, as YYYY-MM-DD. */
const dayKey = (recoveryPoint: string): string => recoveryPointTime(recoveryPoint).toISOString().slice(0, 10);

/**
 * The newest Backup of each of the `count` most recent periods that hold any
 * Backup. Empty periods are skipped, so a gap never uses up a slot.
 * `newestFirst` must already be sorted newest first.
 */
function newestPerPeriod(newestFirst: readonly string[], periodOf: (rp: string) => string, count: number): string[] {
  const chosen: string[] = [];
  const seen = new Set<string>();
  for (const rp of newestFirst) {
    const period = periodOf(rp);
    if (seen.has(period)) continue;
    if (seen.size >= count) break;
    seen.add(period);
    chosen.push(rp);
  }
  return chosen;
}

/**
 * The recovery points one tier group keeps: every Backup inside the window, the newest per day, week and
 * month up to the configured counts. `protectNewest` also keeps the group's newest Backup, which is how the
 * newest Verified Backup is always protected (#2106).
 */
function keptByTiers(group: readonly string[], policy: RetentionPolicy, protectNewest: boolean): Set<string> {
  const cutoff = policy.now.getTime() - policy.windowHours * HOUR_MS;
  const kept = new Set<string>();
  for (const rp of group) {
    if (recoveryPointTime(rp).getTime() >= cutoff) kept.add(rp);
  }
  // Recovery points are ISO-like strings, so sorting them sorts them by time.
  const newestFirst = [...group].sort().reverse();
  if (protectNewest && newestFirst.length > 0) kept.add(newestFirst[0]);
  for (const rp of newestPerPeriod(newestFirst, dayKey, policy.dailyCount)) kept.add(rp);
  for (const rp of newestPerPeriod(newestFirst, weekKey, policy.weeklyCount)) kept.add(rp);
  for (const rp of newestPerPeriod(newestFirst, monthKey, policy.monthlyCount)) kept.add(rp);
  return kept;
}

/**
 * Pure: decides which candidate Backups to keep under the policy. Performs no I/O.
 *
 * The configured tiers apply independently to two groups, and the retained set is their union (#2106):
 * - Verified Backups, where the newest Verified Backup is always kept;
 * - complete Backups whose Release is unknown. They stay visible and restorable and are expired like any
 *   other tier overflow, but they never take a tier slot from a Verified Backup, and the tiers never count
 *   them as Verified.
 */
export function selectRetention(candidates: readonly RetentionCandidate[], policy: RetentionPolicy): RetentionSelection {
  const verified = candidates.filter((c) => c.verified).map((c) => c.recoveryPoint);
  const unknownRelease = candidates.filter((c) => !c.verified).map((c) => c.recoveryPoint);
  const kept = new Set([
    ...keptByTiers(verified, policy, true),
    ...keptByTiers(unknownRelease, policy, false),
  ]);

  const keep = candidates.map((c) => c.recoveryPoint).filter((rp) => kept.has(rp));
  const expire = candidates.map((c) => c.recoveryPoint).filter((rp) => !kept.has(rp));
  return { keep, expire };
}
