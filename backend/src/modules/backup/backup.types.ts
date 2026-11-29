import type { RpoStatus } from './backup-protection';
import type { StorageAvailability } from './backup-storage';

/** Every step of a Backup attempt, in the order it runs (#2111). */
export const BACKUP_STEPS = [
  'storage',
  'prepare',
  'version-check',
  'snapshot',
  'dump',
  'globals',
  'uploads-archive',
  'checks',
  'encrypt',
  'store',
  'manifest',
  'publish',
] as const;

export type BackupStep = (typeof BACKUP_STEPS)[number];

/** Hard limit for one attempt, from start to the lock being released. */
export const BACKUP_TIMEOUT_MS = 20 * 60 * 1000;

/**
 * A failure at one step. `safeMessage` is the only error text that may leave
 * the module: API responses, status, and logs all use it, never the raw cause.
 */
export class BackupStepError extends Error {
  constructor(
    readonly step: BackupStep,
    readonly safeMessage: string,
    readonly cause?: unknown,
  ) {
    super(safeMessage);
    this.name = 'BackupStepError';
  }
}

/** Thrown when Backup storage cannot be read. Listing reports it as "unavailable", never as an empty list. */
export class BackupStorageUnavailableError extends Error {
  constructor(message = 'Backup storage is unavailable') {
    super(message);
    this.name = 'BackupStorageUnavailableError';
  }
}

/**
 * A failed attempt whose manifest withdrawal could not be confirmed. The directory keeps its publishing marker, so it is
 * never listed. The lock is kept until the process restarts and startup withdraws the manifest (#2106).
 */
export class WithdrawalUnconfirmedError extends BackupStepError {
  constructor() {
    super('manifest', 'The manifest of this failed Backup could not be confirmed removed');
    this.name = 'WithdrawalUnconfirmedError';
  }
}

/** The reason an attempt's AbortController was aborted by the hard timeout. */
export class BackupTimeoutError extends Error {
  constructor() {
    // Derived from the authoritative limit, so the message cannot drift from the enforced deadline.
    super(`Timed out after ${Math.round(BACKUP_TIMEOUT_MS / 60_000)} minutes`);
    this.name = 'BackupTimeoutError';
  }
}

export interface BackupAttemptRecord {
  /** The snapshot's Recovery point. Null when the attempt failed before the snapshot was taken. */
  recoveryPoint: string | null;
  /** When the attempt started. Operational status only; the Recovery point is not this time. */
  startedAt: string;
  endedAt: string | null;
  result: 'succeeded' | 'failed';
  failedStep: BackupStep | null;
  /** Sanitised: a fixed phrase per step, never raw tool or SDK output. */
  error: string | null;
}

/** The check results recorded in a Backup's manifest (spec story 38). Decryption is never verified by a Backup. */
export interface BackupCheckResults {
  uploadsReferences: 'passed';
  dumpReadable: 'passed';
  applicationRoleInGlobals: 'passed';
  decryption: 'not verified';
}

export interface BackupListItem {
  recoveryPoint: string;
  release: string;
  archiveSize: number;
  postgres: { serverMajor: number; clientMajor: number };
  checks: BackupCheckResults;
}

export interface MalformedBackupItem {
  recoveryPoint: string;
  reason: string;
}

/**
 * The storage view. `rpo` and `storage` are on both variants: when storage is unreadable the RPO is
 * "unknown", and the storage availability is still reported (#2115).
 */
export type BackupListResult =
  | {
      state: 'ok';
      backups: BackupListItem[];
      malformed: MalformedBackupItem[];
      /** Backups listed but not counted as Verified (unreleased). They never count towards the RPO. */
      unreleasedCount: number;
      rpo: RpoStatus;
      storage: StorageAvailability;
    }
  | { state: 'unavailable'; reason: string; rpo: RpoStatus; storage: StorageAvailability };

/**
 * Time kept back from the Backup deadline for the work that follows an abort: withdrawing a manifest, and the alarm that
 * reports an operation still running after the deadline (#2106). Reporting never releases the lock.
 */
export const BACKUP_WITHDRAW_RESERVE_MS = 60 * 1000;

/** The part of a retention pass that failed. Each part is independent except the storage steps, which run in order. */
export type RetentionStep = 'settings' | 'list' | 'expire' | 'incomplete' | 'unexpected';

/** The last retention pass. Shown separately from Backup results; a failure here never changes an attempt. */
export interface RetentionRecord {
  startedAt: string;
  endedAt: string;
  result: 'succeeded' | 'failed' | 'skipped';
  expiredBackups: number;
  incompleteAttempts: number;
  failedStep: RetentionStep | null;
  /** A fixed, safe phrase: never raw filesystem text. */
  message: string | null;
}

/**
 * Rejects as soon as `signal` aborts, so a database or storage call that does not take the signal
 * cannot hold the Backup lock past the deadline (#2106). The underlying call is not cancelled, but
 * the Backup no longer waits for it.
 */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    work.catch(() => undefined);
    return Promise.reject(signal.reason ?? new Error('Backup was cancelled'));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('Backup was cancelled'));
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/** Rejects after `ms` if `work` has not settled. Used to bound cleanup after the deadline has passed. */
export function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error('timed out')), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}
