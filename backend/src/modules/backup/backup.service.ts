import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DataSource } from 'typeorm';
import { AuditLogService } from '../audit-logs/services/audit-log.service';
import { PostgresClientStatus, PostgresClientStatusService } from '../postgres-client/postgres-client-status.service';
import { AppRelease } from '../../config/app-release.factory';
import type { DatabaseTlsPolicy } from '../../config/database-tls';
import { BackupConfigResult, RecoveryHold } from './backup.config';
import { runBackupAttempt, BackupAttemptDeps, BackupAttemptResult, untilSettled } from './backup-attempt';
import { formatRecoveryPoint, isVerifiedRelease, recoveryPointTime } from './backup-manifest';
import { computeRpo } from './backup-protection';
import { ProcessRunner } from './backup-process-runner';
import { listStoredBackups } from './backup-listing';
import { runRetentionPass } from './backup-retention-pass';
import { BackupSettingsService } from './backup-settings.service';
import { clearStagingFiles, clearUnfinishedPublications, storageAvailability, StorageAvailability } from './backup-storage';
import {
  BackupAttemptRecord,
  BackupListResult,
  BackupStepError,
  BackupStorageUnavailableError,
  BackupTimeoutError,
  BACKUP_TIMEOUT_MS,
  BACKUP_WITHDRAW_RESERVE_MS,
  PublicationUnknownError,
  WithdrawalUnconfirmedError,
  RetentionRecord,
} from './backup.types';

/** Read through the object: ESM named imports of built-ins are snapshots, so tests can intercept these calls. */
const fsp = fs.promises;

export const BACKUP_OPTIONS = Symbol('BACKUP_OPTIONS');

export interface BackupServiceOptions {
  config: BackupConfigResult;
  runner: ProcessRunner;
  /** Connection settings for the PostgreSQL tools, without TLS. */
  toolEnv: NodeJS.ProcessEnv;
  /** The database TLS policy, shared with the application (database-tls.ts). */
  tls: DatabaseTlsPolicy;
  appRole: string;
  uploadsDir: string;
  release: AppRelease;
  /** Recovery environment hold on Backups, startup cleanup and retention (#2113). */
  recovery: RecoveryHold;
  timeoutMs?: number;
  /** Where plaintext staging lives. Unset means the system temporary directory. Tests give each harness its own (#2106). */
  stagingParent?: string;
  now?: () => Date;
}

/**
 * A started attempt. `attemptId` is the start time in compact UTC form. It names the attempt's workspace and
 * its audit entry. The Recovery point is only known once the snapshot is taken, so it is recorded on the
 * attempt record instead.
 */
export interface BackupStartAccepted {
  attemptId: string;
  startedAt: string;
}

/** Who asked for a Backup. Only a manual start is audited; scheduled runs are not (#2112). */
export type BackupTrigger = { kind: 'manual'; userId: string; username?: string } | { kind: 'scheduled' };

export interface BackupStatusView {
  configured: boolean;
  /** Names of missing or invalid deployment settings. Never their values. */
  missingSettings: string[];
  running: BackupStartAccepted | null;
  /** Null means "no attempt since restart". */
  lastAttempt: BackupAttemptRecord | null;
  noAttemptSinceRestart: boolean;
  /** The last retention pass, shown apart from Backup results (#2114). Null means none since restart. */
  lastRetention: RetentionRecord | null;
  /** Whether this copy is a recovery environment whose Backups and retention are held (#2113). */
  recoveryHold: RecoveryHold;
  postgresClient: PostgresClientView;
  release: { version: string; status: AppRelease['status']; configurationError: string | null };
  startup: 'starting' | 'ready' | 'failed';
  startupError: string | null;
  /**
   * Set when a publication is unresolved: its manifest withdrawal could not be confirmed, or its commit could not be
   * established. Cleared only by a restart, which reads the state from storage (#2106).
   */
  unresolvedWarning: string | null;
  /** Set when the last published Backup's directory flush was not confirmed. The Backup is committed (#2106). */
  durabilityWarning: string | null;
}

export type PostgresClientView =
  | { state: 'unchecked' }
  | { state: 'compatible'; clientMajor: number; serverMajor: number }
  | { state: 'mismatch'; clientMajor: number; serverMajor: number }
  | { state: 'unavailable'; reason: string };

/**
 * Owns Backup behaviour: starting attempts under one in-process lock, running retention after each attempt,
 * in-memory status, listing from Backup storage, and the audit entry for accepted manual starts (#2111).
 * BackupScheduleService starts scheduled runs through start(), so they share this lock and its refusals.
 */
@Injectable()
export class BackupService implements OnApplicationBootstrap {
  private readonly logger = new Logger(BackupService.name);
  private running: BackupStartAccepted | null = null;
  private lastAttempt: BackupAttemptRecord | null = null;
  private lastRetention: RetentionRecord | null = null;
  private unresolvedWarning: string | null = null;
  private durabilityWarning: string | null = null;
  /**
   * Set when a publication is unresolved: its manifest could not be confirmed withdrawn, or its commit could not be
   * established. The lock is then kept, so no Backup or retention runs until the process restarts and startup has
   * checked Backup storage (#2106).
   */
  private unresolved: string | null = null;
  /** Set once a startup has checked Backup storage for unfinished publications. */
  private publicationsChecked = false;
  private startup: 'starting' | 'ready' | 'failed' = 'starting';
  private startupError: string | null = null;
  /** Resolves once startup cleanup has finished, so the catch-up Backup never races the clearing of `.tmp/` (#2112). */
  private readonly startupSettled: Promise<void>;
  private resolveStartupSettled: () => void = () => undefined;

  constructor(
    @Inject(BACKUP_OPTIONS) private readonly options: BackupServiceOptions,
    private readonly dataSource: DataSource,
    private readonly postgresClient: PostgresClientStatusService,
    private readonly auditLog: AuditLogService,
    private readonly settings: BackupSettingsService,
  ) {
    this.startupSettled = new Promise<void>((resolve) => {
      this.resolveStartupSettled = resolve;
    });
  }

  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.prepareStartup();
    } finally {
      this.resolveStartupSettled();
    }
  }

  /** Settles once startup cleanup has run, whatever its outcome. */
  whenStartupSettled(): Promise<void> {
    return this.startupSettled;
  }

  /**
   * Whether storage holds a complete Backup (valid manifest, matching archive) whose Recovery point is at or after
   * `at`, whatever its trigger or Release. Throws when Backup storage cannot be read, so the caller never treats an
   * unreadable store as an empty one (#2112).
   */
  async hasCompleteBackupSince(at: Date): Promise<boolean> {
    const root = this.storageRoot();
    if (root === null) throw new BackupStorageUnavailableError('Backup storage is not configured');
    const storage = storageAvailability(root);
    if (storage.available === false) throw new BackupStorageUnavailableError(storage.reason);
    const listing = await listStoredBackups(root);
    return listing.backups.some((backup) => recoveryPointTime(backup.recoveryPoint).getTime() >= at.getTime());
  }

  /**
   * Clears plaintext staging, then `.tmp/` before any Backup can start. Staging is cleared whether or not the environment
   * is held, because removing it writes no Backup (#2106). Completed Backups live beside `.tmp/`, not inside it, so they
   * are never touched. `.tmp/` is skipped, with Backups still refused, while the environment is held or storage is
   * unavailable (#2111).
   */
  async prepareStartup(): Promise<void> {
    // Every startup begins unchecked. Only a startup that reaches the publication check sets the flag again (#2106).
    this.publicationsChecked = false;
    const root = this.storageRoot();
    if (root === null) {
      this.startup = 'ready';
      return;
    }
    try {
      // Removing plaintext residue writes no Backup, so it runs whether or not the environment is held or storage is
      // available (#2106, #2111). Without a configured storage root no staging path is known.
      await clearStagingFiles(root, this.options.stagingParent);
    } catch (error) {
      this.startup = 'failed';
      this.startupError = 'Temporary Backup files could not be cleared at startup';
      this.logger.error(`${this.startupError} (${(error as Error)?.name ?? 'error'})`);
      return;
    }
    if (this.options.recovery.held || !storageAvailability(root).available) {
      this.startup = 'ready';
      return;
    }
    try {
      await clearTemporaryFiles(root);
      // An unfinished publication is withdrawn before any Backup can start. If that cannot be confirmed, Backups stay
      // refused, so the directory can never become a successful Backup after a restart (#2106).
      if (!(await clearUnfinishedPublications(root))) {
        this.startup = 'failed';
        this.startupError = 'An unfinished Backup publication could not be withdrawn or checked. Check Backup storage, then restart.';
        this.logger.error(this.startupError);
        return;
      }
      this.publicationsChecked = true;
      this.startup = 'ready';
    } catch (error) {
      this.startup = 'failed';
      this.startupError = 'Temporary Backup files could not be cleared at startup';
      this.logger.error(`${this.startupError} (${(error as Error)?.name ?? 'error'})`);
    }
  }

  /**
   * Accepts one Backup or throws. The lock is taken synchronously, before any await, so two requests cannot both be
   * accepted. Manual and scheduled starts share this path (#2112). Only an accepted manual start is audited.
   */
  async start(trigger: BackupTrigger): Promise<BackupStartAccepted> {
    if (!this.options.config.configured) {
      throw new ServiceUnavailableException('Backups are not configured');
    }
    // A recovery environment writes nothing to Backup storage until the operator allows it (#2113).
    // This is the only way an attempt starts, so no Backup or retention runs there.
    if (this.options.recovery.held) {
      throw new ServiceUnavailableException(this.options.recovery.reason ?? 'Backups are held in this recovery environment');
    }
    if (this.startup === 'starting') throw new ServiceUnavailableException('Backups are starting');
    if (this.startup === 'failed') {
      throw new ServiceUnavailableException('Backups are disabled until temporary files can be cleared');
    }
    if (this.unresolved) throw new ServiceUnavailableException(this.unresolved);
    // Refused before anything is written, so a missing or unwritable directory never receives files (#2111).
    const storage = storageAvailability(this.storageRoot() ?? '');
    if (!storage.available) throw new ServiceUnavailableException('Backup storage is unavailable');
    // Storage that was unavailable at startup was not checked for unfinished publications, so Backups wait for a restart
    // that checks them (#2106).
    if (!this.publicationsChecked) {
      throw new ServiceUnavailableException('Unfinished Backup publications have not been checked since startup. Restart the backend.');
    }
    if (this.running) throw new ConflictException('A Backup is already running');

    const now = this.now();
    const accepted: BackupStartAccepted = {
      attemptId: formatRecoveryPoint(now),
      startedAt: now.toISOString(),
    };
    this.running = accepted;
    void this.execute(accepted);

    if (trigger.kind === 'manual') await this.audit(trigger, accepted.attemptId);
    return accepted;
  }

  getStatus(): BackupStatusView {
    const config = this.options.config;
    const client = this.postgresClient.getStatus();
    return {
      configured: config.configured,
      missingSettings: missingSettingNames(config),
      running: this.running,
      lastAttempt: this.lastAttempt,
      noAttemptSinceRestart: this.lastAttempt === null,
      lastRetention: this.lastRetention,
      recoveryHold: this.options.recovery,
      postgresClient: toClientView(client),
      release: {
        version: this.options.release.version,
        status: this.options.release.status,
        configurationError: this.options.release.configurationError,
      },
      startup: this.startup,
      unresolvedWarning: this.unresolvedWarning,
      durabilityWarning: this.durabilityWarning,
      startupError: this.startupError,
    };
  }

  /**
   * Lists complete Backups straight from Backup storage. Any storage failure is "unavailable", never an empty list.
   */
  async listBackups(): Promise<BackupListResult> {
    const root = this.storageRoot();
    if (root === null) {
      const storage: StorageAvailability = { available: false, reason: 'Backup storage is not configured' };
      return { state: 'unavailable', reason: storage.reason, rpo: computeRpo({ storageReadable: false, newestVerifiedRecoveryPoint: null, now: this.now() }), storage };
    }
    const storage = storageAvailability(root);
    if (storage.available === false) {
      return { state: 'unavailable', reason: storage.reason, rpo: computeRpo({ storageReadable: false, newestVerifiedRecoveryPoint: null, now: this.now() }), storage };
    }
    try {
      const listing = await listStoredBackups(root);
      // Only released Backups are Verified, so only they count towards the RPO (#2115).
      const verified = listing.backups.find((backup) => isVerifiedRelease(backup.release));
      return {
        state: 'ok',
        backups: listing.backups,
        malformed: listing.malformed,
        unreleasedCount: listing.backups.filter((backup) => !isVerifiedRelease(backup.release)).length,
        rpo: computeRpo({ storageReadable: true, newestVerifiedRecoveryPoint: verified?.recoveryPoint ?? null, now: this.now() }),
        storage,
      };
    } catch (error) {
      if (error instanceof BackupStorageUnavailableError) {
        return { state: 'unavailable', reason: 'Backup storage is unavailable', rpo: computeRpo({ storageReadable: false, newestVerifiedRecoveryPoint: null, now: this.now() }), storage: { available: false, reason: 'Backup storage cannot be read' } };
      }
      throw error;
    }
  }

  /** The Backup storage root from deployment configuration, or null when configuration is incomplete. */
  private storageRoot(): string | null {
    return this.options.config.config?.storageDir ?? null;
  }

  /**
   * Runs one attempt. The 20-minute deadline aborts the attempt's work and the retention pass, but it does not release
   * the lock: the lock is released only once every operation the attempt started has settled (#2111, #2106). An
   * unresolved publication keeps the lock until restart.
   */
  private async execute(accepted: BackupStartAccepted): Promise<void> {
    // One deadline covers the attempt and the retention pass, and aborts their work at the whole budget. Each operation
    // is still awaited to settlement, and the reserve only sets when an overdue operation is reported (#2106).
    const budget = this.options.timeoutMs ?? BACKUP_TIMEOUT_MS;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new BackupTimeoutError()), budget);
    try {
      await this.runAttempt(accepted, deadline.signal);
      // Retention runs after every attempt, success or failure, under the same lock and deadline (#2114).
      if (!this.unresolved) await this.runRetention(deadline.signal);
    } finally {
      clearTimeout(timer);
      if (!this.unresolved) this.running = null;
    }
  }

  private async runAttempt(accepted: BackupStartAccepted, signal: AbortSignal): Promise<void> {
    let failure: unknown = null;
    let failed = false;
    // Set when the snapshot is taken. A failed attempt that got that far still reports its Recovery point.
    let recoveryPoint: string | null = null;
    let published: string | null = null;
    let durability: BackupAttemptResult['durability'] = 'confirmed';
    try {
      const result = await this.attempt(accepted.attemptId, signal, (point) => (recoveryPoint = point));
      published = result.recoveryPoint;
      durability = result.durability;
    } catch (error) {
      failed = true;
      failure = error;
    }
    const endedAt = this.now().toISOString();
    this.lastAttempt = failed
      ? this.failureRecord(accepted, recoveryPoint, endedAt, failure)
      : {
          recoveryPoint: published,
          startedAt: accepted.startedAt,
          endedAt,
          result: 'succeeded',
          failedStep: null,
          error: null,
        };
    const label = recoveryPoint ? `Backup ${recoveryPoint}` : `Attempt ${accepted.attemptId}`;
    if (failed && failure instanceof WithdrawalUnconfirmedError) {
      this.unresolvedWarning = `${label}: its manifest could not be confirmed removed. The Backup is not listed. Backups and retention stay refused until the backend restarts after Backup storage is checked.`;
      this.unresolved = this.unresolvedWarning;
      this.logger.error(this.unresolvedWarning);
    } else if (failed && failure instanceof PublicationUnknownError) {
      // Nothing is withdrawn or assumed failed. A restart reads the marker from storage and decides (#2106).
      this.unresolvedWarning = `${label}: its publishing marker could not be checked, so its publication is unknown. The Backup is not listed for now. Backups and retention stay refused until the backend restarts after Backup storage is checked.`;
      this.unresolved = this.unresolvedWarning;
      this.logger.error(this.unresolvedWarning);
    } else if (!failed) {
      this.unresolvedWarning = null;
      this.durabilityWarning =
        durability === 'confirmed'
          ? null
          : `${label}: it is published, but the storage did not confirm the flush to disk. A power loss before the disk does may leave it unlisted.`;
      if (this.durabilityWarning) this.logger.warn(this.durabilityWarning);
    }
    if (failed) {
      this.logger.warn(`${label} failed at ${this.lastAttempt.failedStep}${causeSummary(failure)}`);
    } else {
      this.logger.log(`Backup ${published} published`);
    }
  }

  /** Never throws: a failed pass is recorded in lastRetention and changes nothing else. `signal` is the Backup deadline. */
  private async runRetention(signal: AbortSignal): Promise<void> {
    if (this.options.recovery.held) {
      this.lastRetention = retentionRecord(this.now().toISOString(), 'skipped', this.options.recovery.reason ?? 'Retention is held');
      return;
    }
    const root = this.storageRoot();
    if (root === null || !storageAvailability(root).available) {
      const now = this.now().toISOString();
      this.lastRetention = retentionRecord(now, 'skipped', 'Backup storage is unavailable, so retention was skipped');
      return;
    }
    try {
      const pass = runRetentionPass(
        {
          root,
          readSettings: () => this.settings.readStored(),
          now: () => this.now(),
        },
        signal,
      );
      // The lock is held until the pass has settled, however long that takes. The deadline only reports (#2106).
      await untilSettled(pass, 'Retention', signal, this.withdrawReserveMs());
      this.lastRetention = await pass;
      if (this.lastRetention.result === 'failed') {
        this.logger.warn(`Retention failed at ${this.lastRetention.failedStep}`);
      }
    } catch {
      this.lastRetention = retentionRecord(this.now().toISOString(), 'failed', 'Retention could not complete', 'unexpected');
    }
  }

  /** The reporting threshold for an overdue operation, scaled down for a short budget (#2106). It never shortens the deadline. */
  private withdrawReserveMs(): number {
    return Math.min(BACKUP_WITHDRAW_RESERVE_MS, Math.floor((this.options.timeoutMs ?? BACKUP_TIMEOUT_MS) / 5));
  }

  private async attempt(
    attemptId: string,
    signal: AbortSignal,
    onRecoveryPoint: (recoveryPoint: string) => void,
  ): Promise<BackupAttemptResult> {
    const deployment = this.options.config.config;
    if (!deployment) throw new Error('Backups are not configured');
    const deps: BackupAttemptDeps = {
      dataSource: this.dataSource,
      versionCheck: () => this.postgresClient.check(),
      runner: this.options.runner,
      config: deployment,
      toolEnv: this.options.toolEnv,
      tls: this.options.tls,
      now: () => this.now(),
      appRole: this.options.appRole,
      uploadsDir: this.options.uploadsDir,
      release: this.options.release.version,
      withdrawReserveMs: this.withdrawReserveMs(),
      stagingParent: this.options.stagingParent,
    };
    return runBackupAttempt(deps, attemptId, signal, onRecoveryPoint);
  }

  private failureRecord(
    accepted: BackupStartAccepted,
    recoveryPoint: string | null,
    endedAt: string,
    error: unknown,
  ): BackupAttemptRecord {
    const stepError =
      error instanceof BackupStepError
        ? error
        : new BackupStepError('storage', 'Unexpected error during the Backup', error);
    return {
      recoveryPoint,
      startedAt: accepted.startedAt,
      endedAt,
      result: 'failed',
      failedStep: stepError.step,
      error: stepError.safeMessage,
    };
  }

  /** Audit failures never block a Backup. The entry holds no secrets. */
  private async audit(actor: { userId: string; username?: string }, attemptId: string): Promise<void> {
    try {
      await this.auditLog.log('BACKUP_INITIATED', 'Backup', 'Backup initiated manually', {
        // entityId is a uuid column; the attempt identifier is not one, so it lives in metadata.
        userId: actor.userId,
        username: actor.username,
        metadata: { attemptId, trigger: 'manual' },
      });
    } catch {
      // Audit must not block the Backup.
    }
  }

  private now(): Date {
    return this.options.now ? this.options.now() : new Date();
  }
}

/**
 * Names the cause of a failed step for the log, without paths, keys or request details. Only the class name of
 * any other cause is named.
 */
function causeSummary(error: unknown): string {
  const cause = error instanceof BackupStepError ? error.cause : undefined;
  if (cause instanceof BackupStorageUnavailableError) return ` (${cause.message})`;
  if (cause instanceof Error) return ` (${cause.name})`;
  return '';
}

/** A retention record for a pass that did not run to completion; the counts are zero. */
function retentionRecord(
  now: string,
  result: Exclude<RetentionRecord['result'], 'succeeded'>,
  message: string,
  failedStep: RetentionRecord['failedStep'] = null,
): RetentionRecord {
  return {
    startedAt: now,
    endedAt: now,
    result,
    expiredBackups: 0,
    incompleteAttempts: 0,
    failedStep,
    message,
  };
}

function missingSettingNames(config: BackupConfigResult): string[] {
  return config.configured ? [] : [...config.missing, ...config.invalid];
}

function toClientView(status: PostgresClientStatus): PostgresClientView {
  if (status.state === 'compatible' || status.state === 'mismatch') {
    return { state: status.state, clientMajor: status.clientMajor, serverMajor: status.serverMajor };
  }
  if (status.state === 'unavailable') return { state: 'unavailable', reason: status.reason };
  return { state: 'unchecked' };
}

/**
 * Removes `<storageDir>/.tmp` and nothing else (#2106). The name is fixed, and the path is refused unless `.tmp`
 * is a real directory: a symlink is never followed, so cleanup cannot reach a completed Backup or anything outside
 * the temporary area. A missing `.tmp` is nothing to clear.
 */
export async function clearTemporaryFiles(storageDir: string): Promise<void> {
  const tmpRoot = path.join(path.resolve(storageDir), '.tmp');
  const entry = await fsp.lstat(tmpRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (entry === null) return;
  if (!entry.isDirectory()) throw new Error('refusing to clear a .tmp that is not a real directory');
  await fsp.rm(tmpRoot, { recursive: true, force: true });
}
