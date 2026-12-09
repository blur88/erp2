import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { BackupService } from './backup.service';
import { BackupSettingsService } from './backup-settings.service';
import {
  BackupSettingsValues,
  latestBackupOccurrence,
  nextBackupOccurrence,
} from './backup-settings';

/** Injection token: whether scheduled runs are enabled in this process (see createScheduleOptions). */
export const BACKUP_SCHEDULING_ENABLED = Symbol('BACKUP_SCHEDULING_ENABLED');

/** The single timer that drives scheduled Backups. */
export const BACKUP_SCHEDULE_TIMER = 'backup-scheduled-run';

export type BackupSchedulingStatus =
  | { state: 'scheduled'; backupTime: string; nextRunAt: string }
  | { state: 'unavailable'; reason: string };

/** Flat on purpose: the project compiles with strict off, which does not narrow a discriminated union. */
interface Decision {
  backupTime: string | null;
  reason: string | null;
  logLevel: 'error' | 'warn';
}

/**
 * Drives the one daily scheduled Backup at the configured Backup time in Malaysia time, and the catch-up
 * Backup on startup (#2112). Scheduled and catch-up runs call the same start operation as "Back up now", and
 * an overlapping run is skipped, not queued.
 *
 * Scheduling stops, with a reason, whenever the stored settings are missing or invalid, or the deployment
 * configuration is incomplete. Saving valid settings re-arms it without a restart, and never starts a Backup.
 */
@Injectable()
export class BackupScheduleService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(BackupScheduleService.name);
  private status: BackupSchedulingStatus = {
    state: 'unavailable',
    reason: 'Scheduling is starting',
  };
  /** The startup catch-up check, settled once it has run or been skipped. Exposed for tests only. */
  catchUpOnStartup: Promise<void> = Promise.resolve();
  /** Bumped on every re-arm or disarm, so a run that was already in flight cannot re-arm a stale schedule. */
  private generation = 0;
  /** Serialises reconciliations so two saves cannot both arm a timer. */
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly settings: BackupSettingsService,
    private readonly backups: BackupService,
    private readonly registry: SchedulerRegistry,
    @Inject(BACKUP_SCHEDULING_ENABLED) private readonly enabled: boolean,
  ) {}

  /**
   * Arms the daily run, then starts the catch-up check. The check is not awaited here: it waits for startup
   * cleanup, which runs in BackupService's own bootstrap hook, so awaiting it from this hook could hold the
   * application's startup on a hook that has not yet run.
   */
  async onApplicationBootstrap(): Promise<void> {
    await this.reconcile();
    this.catchUpOnStartup = this.backups
      .whenStartupSettled()
      .then(() => this.catchUp())
      .catch((error: unknown) =>
        this.logger.error(`Catch-up Backup check failed: ${describe(error)}`),
      );
  }

  onModuleDestroy(): void {
    this.disarm();
  }

  getSchedulingStatus(): BackupSchedulingStatus {
    return this.status;
  }

  /**
   * Saves valid settings, then re-times scheduling from the stored row. An invalid save throws before anything
   * is written and leaves scheduling alone. A change never starts a Backup.
   */
  async updateSettings(
    input: unknown,
    actor: { userId: string; username?: string },
  ): Promise<BackupSettingsValues> {
    const saved = await this.settings.update(input, actor);
    await this.reconcile();
    return saved;
  }

  /** Re-reads the stored settings and re-arms or stops scheduling. Also used after a restore. */
  reconcile(): Promise<void> {
    const run = this.queue.then(() => this.reconcileNow());
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async reconcileNow(): Promise<void> {
    this.disarm();
    const decision = await this.decide();
    if (decision.reason !== null || decision.backupTime === null) {
      this.setUnavailable(decision);
      return;
    }
    this.schedule(
      decision.backupTime,
      nextBackupOccurrence(new Date(), decision.backupTime),
      this.generation,
    );
  }

  private async decide(): Promise<Decision> {
    if (!this.enabled) {
      return keepOff(
        'warn',
        'scheduled Backups are turned off in this environment',
      );
    }

    // Checked before any settings are read: a recovery environment changes nothing on the bucket (#2113).
    const health = this.backups.getStatus();
    if (health.recoveryHold.held) {
      return keepOff(
        'warn',
        health.recoveryHold.reason ??
          'scheduled Backups are held in this recovery environment',
      );
    }

    let stored;
    try {
      stored = await this.settings.readStored();
    } catch {
      return keepOff(
        'error',
        'Backup settings could not be read from the database. Scheduling is stopped until they can be.',
      );
    }
    if (stored.state === 'missing') {
      return keepOff(
        'error',
        'Backup settings are missing from the database. Save valid settings to resume scheduling.',
      );
    }
    if (stored.state === 'invalid') {
      const fields = stored.errors.map((error) => error.field).join(', ');
      return keepOff(
        'error',
        `Stored Backup settings are invalid (${fields || 'unknown field'}). Save valid settings to resume scheduling.`,
      );
    }

    return {
      backupTime: stored.settings.backupTime,
      reason: null,
      logLevel: 'warn',
    };
  }

  private setUnavailable(decision: Decision): void {
    this.status = {
      state: 'unavailable',
      reason: decision.reason ?? 'scheduling is not available',
    };
    if (decision.logLevel === 'error')
      this.logger.error(
        `Backup scheduling is unavailable: ${this.status.reason}`,
      );
    else
      this.logger.warn(
        `Backup scheduling is unavailable: ${this.status.reason}`,
      );
  }

  /**
   * Takes one catch-up Backup when the most recent occurrence of the Backup time has no complete Backup at or
   * after it. Runs only when the scheduled Backup could run: settings valid, storage available, no hold. Missed
   * occurrences are not replayed, and a failed catch-up is not retried before the next occurrence or start.
   */
  private async catchUp(): Promise<void> {
    const decision = await this.decide();
    if (decision.reason !== null || decision.backupTime === null) {
      this.setUnavailable(decision);
      return;
    }
    const occurrence = latestBackupOccurrence(new Date(), decision.backupTime);

    let satisfied: boolean;
    try {
      satisfied = await this.backups.hasCompleteBackupSince(occurrence);
    } catch {
      this.logger.warn(
        `Catch-up Backup for ${occurrence.toISOString()} skipped: Backup storage could not be read`,
      );
      return;
    }
    // Logged either way, so an operator (and the production-image gate) can see that the startup decision was made.
    if (satisfied) {
      this.logger.log(
        `Catch-up not needed: a complete Backup exists since ${occurrence.toISOString()}`,
      );
      return;
    }

    try {
      await this.backups.start({ kind: 'scheduled' });
      this.logger.log(
        `Catch-up Backup started for ${occurrence.toISOString()}`,
      );
    } catch (error) {
      this.logger.warn(
        `Catch-up Backup for ${occurrence.toISOString()} skipped: ${describe(error)}`,
      );
    }
  }

  private schedule(backupTime: string, target: Date, generation: number): void {
    const delay = Math.max(0, target.getTime() - Date.now());
    this.registry.addTimeout(
      BACKUP_SCHEDULE_TIMER,
      setTimeout(() => void this.fire(target, generation), delay),
    );
    this.status = {
      state: 'scheduled',
      backupTime,
      nextRunAt: target.toISOString(),
    };
  }

  private async fire(target: Date, generation: number): Promise<void> {
    if (generation !== this.generation) return;
    if (this.registry.doesExist('timeout', BACKUP_SCHEDULE_TIMER))
      this.registry.deleteTimeout(BACKUP_SCHEDULE_TIMER);

    // Settings can change after arming (for example a direct database change), so the same checks as arming run
    // again before a scheduled run starts. Invalid settings stop scheduling, with the reason shown, and a valid
    // save re-arms it (#2112).
    const decision = await this.decide();
    if (generation !== this.generation) return;
    if (decision.reason !== null || decision.backupTime === null) {
      this.setUnavailable(decision);
      return;
    }

    try {
      await this.backups.start({ kind: 'scheduled' });
      this.logger.log(`Scheduled Backup started for ${target.toISOString()}`);
    } catch (error) {
      // Skipped, never queued: the next run is the next occurrence.
      if (error instanceof ConflictException) {
        this.logger.warn(
          `Scheduled Backup for ${target.toISOString()} skipped: a Backup is already running`,
        );
      } else {
        this.logger.warn(
          `Scheduled Backup for ${target.toISOString()} skipped: ${describe(error)}`,
        );
      }
    }

    if (generation !== this.generation) return;
    // Never re-arms into the past after a long suspension: a missed occurrence is not replayed.
    const from = new Date(Math.max(target.getTime(), Date.now()));
    const next = nextBackupOccurrence(from, decision.backupTime);
    this.schedule(decision.backupTime, next, generation);
  }

  private disarm(): void {
    this.generation += 1;
    if (this.registry.doesExist('timeout', BACKUP_SCHEDULE_TIMER))
      this.registry.deleteTimeout(BACKUP_SCHEDULE_TIMER);
  }
}

function keepOff(logLevel: 'error' | 'warn', reason: string): Decision {
  return { backupTime: null, reason, logLevel };
}

function describe(error: unknown): string {
  return (error as Error)?.message ?? 'unknown error';
}
