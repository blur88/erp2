import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  isRecoveryPoint,
  isVerifiedRelease,
  MANIFEST_NAME,
} from './backup-manifest';
import { listStoredBackups } from './backup-listing';
import { RetentionCandidate, selectRetention } from './backup-retention';
import type { StoredBackupSettings } from './backup-settings.service';
import { fsyncPath } from './backup-storage';
import {
  BackupStorageUnavailableError,
  RetentionRecord,
  RetentionStep,
} from './backup.types';

/** Read through the object: ESM named imports of built-ins are snapshots, so tests can intercept these calls. */
const fsp = fs.promises;

/** Recovery-point directories with no manifest for longer than this are removed, judged by modification time. */
export const INCOMPLETE_ATTEMPT_AGE_MS = 24 * 60 * 60 * 1000;

export interface RetentionPassDeps {
  /** The Backup storage root. */
  root: string;
  /** Reads the stored settings. Retention runs only when they are valid. */
  readSettings: () => Promise<StoredBackupSettings>;
  now: () => Date;
}

/**
 * One retention pass (#2111). It never throws: every outcome is in the returned record. An expired Backup's
 * manifest is removed first, so an interrupted deletion leaves an incomplete directory, never a listed Backup
 * without its archive. Each storage operation is awaited to settlement; the deadline stops the pass between steps,
 * and the caller holds the Backup lock until the pass returns (#2106).
 */
export async function runRetentionPass(
  deps: RetentionPassDeps,
  signal: AbortSignal,
): Promise<RetentionRecord> {
  const startedAt = deps.now();
  const counts = { expiredBackups: 0, incompleteAttempts: 0 };
  let failure: { step: RetentionStep; message: string } | null = null;
  const finish = (
    result: RetentionRecord['result'],
    message: string | null = null,
  ): RetentionRecord => ({
    startedAt: startedAt.toISOString(),
    endedAt: deps.now().toISOString(),
    result,
    ...counts,
    failedStep: failure?.step ?? null,
    message: failure?.message ?? message,
  });

  let stored: StoredBackupSettings;
  try {
    stored = await deps.readSettings();
  } catch {
    failure = {
      step: 'settings',
      message: 'Backup settings could not be read',
    };
    return finish('failed');
  }
  if (stored.state !== 'valid') {
    return finish(
      'skipped',
      'Backup settings are missing or invalid, so retention was skipped',
    );
  }
  const settings = stored.settings;
  const now = deps.now();

  let listing: Awaited<ReturnType<typeof listStoredBackups>>;
  try {
    listing = await listStoredBackups(deps.root);
  } catch (error) {
    failure = { step: 'list', message: storageMessage(error, signal) };
    return finish('failed');
  }

  const candidates: RetentionCandidate[] = listing.backups.map((backup) => ({
    recoveryPoint: backup.recoveryPoint,
    verified: isVerifiedRelease(backup.release),
  }));
  const { expire } = selectRetention(candidates, {
    dailyCount: settings.retentionDailyCount,
    weeklyCount: settings.retentionWeeklyCount,
    monthlyCount: settings.retentionMonthlyCount,
  });

  try {
    for (const recoveryPoint of [...expire].sort()) {
      throwIfAborted(signal);
      await removeBackup(deps.root, recoveryPoint);
      counts.expiredBackups += 1;
    }
  } catch (error) {
    failure = {
      step: 'expire',
      message: storageMessage(
        error,
        signal,
        'Expired Backups could not be deleted',
      ),
    };
    return finish('failed');
  }

  try {
    counts.incompleteAttempts = await removeIncompleteAttempts(
      deps.root,
      now,
      signal,
    );
  } catch (error) {
    failure = {
      step: 'incomplete',
      message: storageMessage(
        error,
        signal,
        'Incomplete attempts could not be removed',
      ),
    };
  }
  return finish(failure ? 'failed' : 'succeeded');
}

/** Removes a Backup: its manifest first (so it is no longer listed), flushed, then the rest of its directory. */
async function removeBackup(
  root: string,
  recoveryPoint: string,
): Promise<void> {
  const dir = recoveryDirFor(root, recoveryPoint);
  await fsp.rm(path.join(dir, MANIFEST_NAME), { force: true });
  await fsyncPath(dir);
  await fsp.rm(dir, { recursive: true, force: true });
}

/**
 * Removes recovery-point directories that have no manifest and whose modification time is more than 24 hours
 * old. A read error on the manifest is never treated as a missing manifest, so only a confirmed absence qualifies.
 */
async function removeIncompleteAttempts(
  root: string,
  now: Date,
  signal: AbortSignal,
): Promise<number> {
  const entries = await fsp.readdir(root, { withFileTypes: true });
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !isRecoveryPoint(entry.name)) continue;
    throwIfAborted(signal);
    const dir = recoveryDirFor(root, entry.name);
    const hasManifest = await fsp
      .lstat(path.join(dir, MANIFEST_NAME))
      .then(() => true)
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
    if (hasManifest) continue;
    const stat = await fsp.lstat(dir);
    if (now.getTime() - stat.mtime.getTime() <= INCOMPLETE_ATTEMPT_AGE_MS)
      continue;
    await fsp.rm(dir, { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

/** The only directory a recovery point may name: a direct child of the root, never `.tmp` or a symlink target. */
function recoveryDirFor(root: string, recoveryPoint: string): string {
  if (!isRecoveryPoint(recoveryPoint))
    throw new Error('refusing to remove a name that is not a recovery point');
  const resolvedRoot = path.resolve(root);
  const target = path.join(resolvedRoot, recoveryPoint);
  if (path.dirname(target) !== resolvedRoot)
    throw new Error('refusing to remove outside Backup storage');
  return target;
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted)
    throw signal.reason ?? new Error('Retention was cancelled');
}

/** Storage errors keep only their fixed phrases. A cancelled pass reports the timeout instead. */
function storageMessage(
  error: unknown,
  signal: AbortSignal,
  fallback = 'Backup storage could not be read',
): string {
  if (signal.aborted) return 'Retention timed out or was cancelled';
  if (error instanceof BackupStorageUnavailableError)
    return 'Backup storage is unavailable';
  return fallback;
}
