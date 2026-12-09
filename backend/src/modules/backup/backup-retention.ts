import { recoveryPointTime } from './backup-manifest';
import { kualaLumpurDay } from './backup-settings';

export interface RetentionCandidate {
  recoveryPoint: string;
  /** True when the Backup is a Verified Backup (complete, read back, Release known). */
  verified: boolean;
}

export interface RetentionPolicy {
  dailyCount: number;
  weeklyCount: number;
  monthlyCount: number;
}

export interface RetentionSelection {
  keep: string[];
  expire: string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** `YYYY-MM-DD` for a Malaysian day index (see kualaLumpurDay). */
const isoDay = (day: number): string =>
  new Date(day * DAY_MS).toISOString().slice(0, 10);

/** The Malaysian day a recovery point falls on. Days, weeks and months are calendar periods in Malaysia time (#2114). */
const dayIndexOf = (recoveryPoint: string): number =>
  kualaLumpurDay(recoveryPointTime(recoveryPoint).getTime());

const dayKey = (recoveryPoint: string): string =>
  isoDay(dayIndexOf(recoveryPoint));

/** The Malaysian Monday that starts the week of a recovery point. Day index 0 (1970-01-01) was a Thursday. */
const weekKey = (recoveryPoint: string): string => {
  const day = dayIndexOf(recoveryPoint);
  const daysSinceMonday = (day + 3) % 7;
  return isoDay(day - daysSinceMonday);
};

/** The Malaysian calendar month of a recovery point, as YYYY-MM. */
const monthKey = (recoveryPoint: string): string =>
  dayKey(recoveryPoint).slice(0, 7);

/**
 * The newest Backup of each of the `count` most recent periods that hold any Backup. Empty periods are skipped,
 * so a gap never uses up a slot. `newestFirst` must already be sorted newest first.
 */
function newestPerPeriod(
  newestFirst: readonly string[],
  periodOf: (rp: string) => string,
  count: number,
): string[] {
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
 * The recovery points one tier group keeps: the newest per day, week and month up to the configured counts.
 * `protectNewest` also keeps the group's newest Backup, which is how the newest Verified Backup is always kept (#2106).
 */
function keptByTiers(
  group: readonly string[],
  policy: RetentionPolicy,
  protectNewest: boolean,
): Set<string> {
  const kept = new Set<string>();
  // Recovery points are ISO-like strings, so sorting them sorts them by time.
  const newestFirst = [...group].sort().reverse();
  if (protectNewest && newestFirst.length > 0) kept.add(newestFirst[0]);
  for (const rp of newestPerPeriod(newestFirst, dayKey, policy.dailyCount))
    kept.add(rp);
  for (const rp of newestPerPeriod(newestFirst, weekKey, policy.weeklyCount))
    kept.add(rp);
  for (const rp of newestPerPeriod(newestFirst, monthKey, policy.monthlyCount))
    kept.add(rp);
  return kept;
}

/**
 * Pure: decides which candidate Backups to keep under the policy. Performs no I/O (#2114).
 *
 * The configured tiers apply independently to two groups, and the retained set is their union (#2106):
 * - Verified Backups, where the newest Verified Backup is always kept, whatever its age;
 * - complete Backups whose Release is unknown. They are kept or expired by the same tiers, but they never take a
 *   tier slot from a Verified Backup, and the tiers never count them as Verified.
 * One Backup can satisfy several tiers, and nothing is copied. Failed, incomplete and malformed attempts are not
 * candidates at all, so they never take the place of a Verified Backup.
 */
export function selectRetention(
  candidates: readonly RetentionCandidate[],
  policy: RetentionPolicy,
): RetentionSelection {
  const verified = candidates
    .filter((c) => c.verified)
    .map((c) => c.recoveryPoint);
  const unknownRelease = candidates
    .filter((c) => !c.verified)
    .map((c) => c.recoveryPoint);
  const kept = new Set([
    ...keptByTiers(verified, policy, true),
    ...keptByTiers(unknownRelease, policy, false),
  ]);

  const keep = candidates
    .map((c) => c.recoveryPoint)
    .filter((rp) => kept.has(rp));
  const expire = candidates
    .map((c) => c.recoveryPoint)
    .filter((rp) => !kept.has(rp));
  return { keep, expire };
}
