import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { DataSource } from 'typeorm';
import { AuditLogService } from '../audit-logs/services/audit-log.service';
import { PostgresClientStatus, PostgresClientStatusService } from '../postgres-client/postgres-client-status.service';
import { AppRelease } from '../../config/app-release.factory';
import type { DatabaseTlsPolicy } from '../../config/database-tls';
import { BackupConfigResult, HeartbeatConfigResult, RecoveryHold } from './backup.config';
import { runBackupAttempt, BackupAttemptDeps, BackupAttemptResult } from './backup-attempt';
import { formatRecoveryPoint, isVerifiedRelease } from './backup-manifest';
import { computeRpo, LocalCopyStatus, readLocalCopy } from './backup-protection';
import { ProcessRunner } from './backup-process-runner';
import { BackupStorage } from './backup-storage';
import { listStoredBackups } from './backup-listing';
import { runRetentionPass } from './backup-retention-pass';
import { BackupSettingsService } from './backup-settings.service';
import {
  BackupAttemptRecord,
  BackupListResult,
  BackupStepError,
  BackupStorageUnavailableError,
  BackupTimeoutError,
  BACKUP_TIMEOUT_MS,
  BACKUP_WITHDRAW_RESERVE_MS,
  untilAborted,
  WithdrawalUnconfirmedError,
  HeartbeatRecord,
  HEARTBEAT_TIMEOUT_MS,
  RetentionRecord,
} from './backup.types';

/** Sends one heartbeat ping and resolves with the HTTP status. Injected so tests never reach the network. */
export type HeartbeatPinger = (url: string, signal: AbortSignal) => Promise<number>;

/** The production pinger: a plain GET. No /start or /fail signal is ever sent. */
export const fetchHeartbeatPinger: HeartbeatPinger = async (url, signal) => {
  const response = await fetch(url, { method: 'GET', signal, redirect: 'error' });
  await response.body?.cancel().catch(() => undefined);
  return response.status;
};

export const BACKUP_OPTIONS = Symbol('BACKUP_OPTIONS');

export interface BackupServiceOptions {
  config: BackupConfigResult;
  /** Null when configuration is incomplete. */
  storage: BackupStorage | null;
  runner: ProcessRunner;
  /** Connection settings for the PostgreSQL tools, without TLS. */
  toolEnv: NodeJS.ProcessEnv;
  /** The database TLS policy, shared with the application (database-tls.ts). */
  tls: DatabaseTlsPolicy;
  appRole: string;
  uploadsDir: string;
  release: AppRelease;
  /** Healthchecks.io heartbeat URLs from deployment configuration (#2115). */
  heartbeat: HeartbeatConfigResult;
  /** Recovery environment hold on scheduling and retention (#2113). */
  recovery: RecoveryHold;
  pingHeartbeat?: HeartbeatPinger;
  heartbeatTimeoutMs?: number;
  timeoutMs?: number;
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
  /** Whether this copy is a recovery environment whose scheduling and retention are held (#2113). */
  recoveryHold: RecoveryHold;
  heartbeat: HeartbeatStatusView;
  postgresClient: PostgresClientView;
  release: { version: string; status: AppRelease['status']; configurationError: string | null };
  startup: 'starting' | 'ready' | 'failed';
  startupError: string | null;
  /** Set when a failed attempt's manifest withdrawal could not be confirmed (decision B). Cleared by the next success. */
  withdrawalWarning: string | null;
}

export interface HeartbeatStatusView {
  /** How many heartbeat URLs are configured, 0 to 2. Their values are never shown. */
  urlCount: number;
  /** Names of heartbeat variables that are missing or invalid. */
  missingSettings: string[];
  lastPing: HeartbeatRecord | null;
}

export type PostgresClientView =
  | { state: 'unchecked' }
  | { state: 'compatible'; clientMajor: number; serverMajor: number }
  | { state: 'mismatch'; clientMajor: number; serverMajor: number }
  | { state: 'unavailable'; reason: string };

/**
 * Owns Backup behaviour: starting attempts under one in-process lock, running
 * retention after each attempt, sending the heartbeat for a Verified Backup,
 * in-memory status, listing from storage, and the audit entry for accepted
 * manual starts (#2111, #2114, #2115). BackupScheduleService starts scheduled
 * runs through start(), so they share this lock and its refusals.
 */
@Injectable()
export class BackupService implements OnApplicationBootstrap {
  private readonly logger = new Logger(BackupService.name);
  private running: BackupStartAccepted | null = null;
  private lastAttempt: BackupAttemptRecord | null = null;
  private lastRetention: RetentionRecord | null = null;
  private lastHeartbeat: HeartbeatRecord | null = null;
  private withdrawalWarning: string | null = null;
  private startup: 'starting' | 'ready' | 'failed' = 'starting';
  private startupError: string | null = null;

  constructor(
    @Inject(BACKUP_OPTIONS) private readonly options: BackupServiceOptions,
    private readonly dataSource: DataSource,
    private readonly postgresClient: PostgresClientStatusService,
    private readonly auditLog: AuditLogService,
    private readonly settings: BackupSettingsService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.prepareStartup();
  }

  /**
   * Clears `.tmp/` before any Backup can start. Completed Backups live beside
   * it, not inside it, so they are never touched.
   */
  async prepareStartup(): Promise<void> {
    const localCopyDir = this.localCopyDir();
    if (localCopyDir === null) {
      this.startup = 'ready';
      return;
    }
    try {
      await clearTemporaryFiles(localCopyDir);
      this.startup = 'ready';
    } catch (error) {
      this.startup = 'failed';
      this.startupError = 'Temporary Backup files could not be cleared at startup';
      this.logger.error(`${this.startupError} (${(error as Error)?.name ?? 'error'})`);
    }
  }

  /**
   * Accepts one Backup or throws. The lock is taken synchronously, before any
   * await, so two requests cannot both be accepted. Manual and scheduled starts
   * share this path (#2112). Only an accepted manual start is audited.
   */
  async start(trigger: BackupTrigger): Promise<BackupStartAccepted> {
    if (!this.options.config.configured) {
      throw new ServiceUnavailableException('Backups are not configured');
    }
    // A recovery environment writes nothing to the bucket until the operator allows it (#2113).
    // This is the only way an attempt starts, so no Backup, retention or heartbeat runs there.
    if (this.options.recovery.held) {
      throw new ServiceUnavailableException(this.options.recovery.reason ?? 'Backups are held in this recovery environment');
    }
    if (this.startup === 'starting') throw new ServiceUnavailableException('Backups are starting');
    if (this.startup === 'failed') {
      throw new ServiceUnavailableException('Backups are disabled until temporary files can be cleared');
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
      heartbeat: {
        urlCount: this.options.heartbeat.urls.length,
        missingSettings: [...this.options.heartbeat.missing, ...this.options.heartbeat.invalid],
        lastPing: this.lastHeartbeat,
      },
      postgresClient: toClientView(client),
      release: {
        version: this.options.release.version,
        status: this.options.release.status,
        configurationError: this.options.release.configurationError,
      },
      startup: this.startup,
      withdrawalWarning: this.withdrawalWarning,
      startupError: this.startupError,
    };
  }

  /**
   * Lists complete Backups straight from storage. A prefix counts only when its
   * manifest and archive both exist and the manifest parses. Any storage failure
   * is "unavailable", never an empty list.
   */
  async listBackups(): Promise<BackupListResult> {
    const localCopy = await this.localCopyStatus();
    if (!this.options.config.configured || !this.options.storage) {
      return {
        state: 'unavailable',
        reason: 'Backup storage is not configured',
        rpo: computeRpo(null, this.now()),
        localCopy,
      };
    }
    try {
      const listing = await listStoredBackups(this.options.storage);
      // Only released Backups are Verified, so only they count towards the RPO (#2115).
      const verified = listing.backups.find((backup) => isVerifiedRelease(backup.release));
      return {
        state: 'ok',
        backups: listing.backups,
        malformed: listing.malformed,
        unreleasedCount: listing.backups.filter((backup) => !isVerifiedRelease(backup.release)).length,
        rpo: computeRpo(verified?.recoveryPoint ?? null, this.now()),
        localCopy,
      };
    } catch (error) {
      if (error instanceof BackupStorageUnavailableError) {
        return {
          state: 'unavailable',
          reason: 'Backup storage is unavailable',
          rpo: computeRpo(null, this.now()),
          localCopy,
        };
      }
      throw error;
    }
  }

  /** The Local copy directory from deployment configuration, or null when configuration is incomplete. */
  private localCopyDir(): string | null {
    return this.options.config.config?.localCopyDir ?? null;
  }

  private async localCopyStatus(): Promise<LocalCopyStatus> {
    const localCopyDir = this.localCopyDir();
    if (localCopyDir === null) return { state: 'unconfigured' };
    return readLocalCopy(localCopyDir);
  }

  /**
   * Runs one attempt under the hard timeout. The lock is released only after
   * the attempt has settled, and the attempt settles only after its child
   * processes and storage requests have stopped (#2111).
   */
  private async execute(accepted: BackupStartAccepted): Promise<void> {
    // One deadline covers the attempt, its heartbeat and the retention pass, so the lock is held for at
    // most the whole budget (#2106). The reserve at the end is for withdrawing an unpublished manifest.
    const budget = this.options.timeoutMs ?? BACKUP_TIMEOUT_MS;
    const reserve = Math.min(BACKUP_WITHDRAW_RESERVE_MS, Math.floor(budget / 5));
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new BackupTimeoutError()), budget - reserve);
    try {
      await this.runAttempt(accepted, deadline.signal);
      // Retention runs after every attempt, success or failure, under the same lock and deadline (#2114).
      await this.runRetention(deadline.signal);
    } finally {
      clearTimeout(timer);
      this.running = null;
    }
  }

  private async runAttempt(accepted: BackupStartAccepted, signal: AbortSignal): Promise<void> {
    let failure: unknown = null;
    let failed = false;
    // Set when the snapshot is taken. A failed attempt that got that far still reports its Recovery point.
    let recoveryPoint: string | null = null;
    let published: string | null = null;
    try {
      published = (await this.attempt(accepted.attemptId, signal, (point) => (recoveryPoint = point))).recoveryPoint;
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
      this.withdrawalWarning = `${label}: its manifest could not be confirmed removed. It may stay listed until retention handles it. No heartbeat was sent for it.`;
      this.logger.error(this.withdrawalWarning);
    } else if (!failed) {
      this.withdrawalWarning = null;
    }
    if (failed) {
      this.logger.warn(`${label} failed at ${this.lastAttempt.failedStep}${causeSummary(failure)}`);
    }
    else {
      this.logger.log(`Backup ${published} published`);
      // Only after the manifest is confirmed. A failed ping never changes the Backup result (#2115).
      await this.sendHeartbeat(published, endedAt, signal);
    }
  }

  /**
   * Pings every configured heartbeat once for a newly published Backup (#2115).
   * Skipped when the Release is unknown in any environment (a Backup that is not
   * Verified sends no ping, #2106), for invalid or unreadable stored settings, and
   * for missing URLs. Never throws, and never changes the Backup result.
   */
  private async sendHeartbeat(recoveryPoint: string, sentAt: string, signal: AbortSignal): Promise<void> {
    // Only a production host pings (#2106, #2113), and only for a Backup whose Release is known: the same Verified
    // definition as the listing and RPO decides.
    if (!this.options.recovery.production) return;
    if (!isVerifiedRelease(this.options.release.version)) return;
    const { urls } = this.options.heartbeat;
    if (urls.length === 0) return;
    if (!(await this.storedSettingsAreValid(signal))) return;

    const failures = (
      await Promise.all(urls.map(({ name, url }) => this.pingOne(name, url, signal)))
    ).filter((failure): failure is string => failure !== null);
    if (failures.length === 0) {
      this.lastHeartbeat = { recoveryPoint, sentAt, result: 'sent', message: null };
      this.logger.log(`Heartbeat sent for Backup ${recoveryPoint}`);
      return;
    }
    const message = failures.join('; ');
    this.lastHeartbeat = { recoveryPoint, sentAt, result: 'failed', message };
    this.logger.warn(`Heartbeat for Backup ${recoveryPoint} was not delivered: ${message}`);
  }

  /** Returns a failure description, or null when the ping got a 2xx answer. Never includes the URL. */
  /** A ping stops at the Backup deadline as well as at its own limit, so it cannot hold the lock past it (#2106). */
  private async pingOne(name: string, url: string, deadline: AbortSignal): Promise<string | null> {
    const pinger = this.options.pingHeartbeat ?? fetchHeartbeatPinger;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.options.heartbeatTimeoutMs ?? HEARTBEAT_TIMEOUT_MS);
    try {
      const status = await pinger(url, AbortSignal.any([controller.signal, deadline]));
      if (status >= 200 && status < 300) return null;
      return `${name} was not delivered (HTTP ${status})`;
    } catch (error) {
      return `${name} was not delivered (${(error as Error)?.name ?? 'error'})`;
    } finally {
      clearTimeout(timer);
    }
  }

  private async storedSettingsAreValid(signal: AbortSignal): Promise<boolean> {
    try {
      return (await untilAborted(this.settings.readStored(), signal)).state === 'valid';
    } catch {
      return false;
    }
  }

  /** Never throws: a failed pass is recorded in lastRetention and changes nothing else. `signal` is the Backup deadline. */
  private async runRetention(signal: AbortSignal): Promise<void> {
    if (this.options.recovery.held) {
      this.lastRetention = retentionRecord(this.now().toISOString(), 'skipped', this.options.recovery.reason ?? 'Retention is held');
      return;
    }
    try {
      const { storage } = this.options;
      const localCopyDir = this.localCopyDir();
      if (localCopyDir === null || !storage) {
        const now = this.now().toISOString();
        this.lastRetention = retentionRecord(now, 'skipped', 'Backup storage is not configured, so retention was skipped');
        return;
      }
      this.lastRetention = await runRetentionPass(
        {
          storage,
          localCopyDir,
          readSettings: () => this.settings.readStored(),
          now: () => this.now(),
        },
        signal,
      );
      if (this.lastRetention.result === 'failed') {
        this.logger.warn(`Retention failed at ${this.lastRetention.failedStep}`);
      }
    } catch {
      this.lastRetention = retentionRecord(this.now().toISOString(), 'failed', 'Retention could not complete', 'unexpected');
    }
  }

  private async attempt(
    attemptId: string,
    signal: AbortSignal,
    onRecoveryPoint: (recoveryPoint: string) => void,
  ): Promise<BackupAttemptResult> {
    const { storage } = this.options;
    const deployment = this.options.config.config;
    if (!deployment || !storage) throw new Error('Backup storage is not configured');
    const deps: BackupAttemptDeps = {
      dataSource: this.dataSource,
      versionCheck: () => this.postgresClient.check(),
      runner: this.options.runner,
      storage,
      config: deployment,
      toolEnv: this.options.toolEnv,
      tls: this.options.tls,
      now: () => this.now(),
      appRole: this.options.appRole,
      uploadsDir: this.options.uploadsDir,
      release: this.options.release.version,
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
        : new BackupStepError('prepare', 'Unexpected error during the Backup', error);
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
 * Names the cause of a failed step for the log, without endpoints, keys or request details. A storage
 * failure carries only the SDK's error name in its message; any other cause is named by its class only.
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
    orphanArchives: 0,
    prunedLocalCopies: 0,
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
 * Removes `<localCopyDir>/.tmp` and nothing else (#2106). The name is fixed, and the
 * path is refused unless `.tmp` is a real directory: a symlink is never followed, so
 * cleanup cannot reach a completed Backup or anything outside the temporary area.
 * A missing `.tmp` is nothing to clear.
 */
export async function clearTemporaryFiles(localCopyDir: string): Promise<void> {
  const tmpRoot = path.join(path.resolve(localCopyDir), '.tmp');
  const entry = await fsp.lstat(tmpRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (entry === null) return;
  if (!entry.isDirectory()) throw new Error('refusing to clear a .tmp that is not a real directory');
  await fsp.rm(tmpRoot, { recursive: true, force: true });
}
