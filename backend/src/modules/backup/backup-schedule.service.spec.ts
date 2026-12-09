import { jest } from '@jest/globals';
import {
  BadRequestException,
  ConflictException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import {
  BackupScheduleService,
  BACKUP_SCHEDULE_TIMER,
} from './backup-schedule.service';
import {
  BACKUP_SETTINGS_DEFAULTS,
  BackupSettingsValues,
  validateBackupSettings,
} from './backup-settings';
import {
  BackupSettingsService,
  StoredBackupSettings,
} from './backup-settings.service';
import { ATTEMPT_FINISH_MS, makeReadyHarness } from './backup-test-fixtures';
import { loadRecoveryHold, RecoveryHold } from './backup.config';

/**
 * 28 Nov 2026 17:00 UTC is 01:00 on 29 Nov in Malaysia. With the default 02:00 Backup time the next run is
 * 18:00 UTC on 28 Nov, one hour away, and the latest occurrence was 18:00 UTC on 27 Nov.
 */
const START = new Date('2026-11-28T17:00:00.000Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

interface Harness {
  schedule: BackupScheduleService;
  stored: { current: StoredBackupSettings | Error };
  /** What hasCompleteBackupSince answers, or the error it throws (unreadable storage). */
  completeSince: { current: boolean | Error };
  hasSince: jest.Mock<(at: Date) => Promise<boolean>>;
  settingsUpdate: jest.Mock<
    (...args: unknown[]) => Promise<BackupSettingsValues>
  >;
  backupStart: jest.Mock<(...args: unknown[]) => Promise<unknown>>;
  registry: SchedulerRegistry;
  backupHarness: Awaited<ReturnType<typeof makeReadyHarness>>;
  /** Each started Backup attempt, whose promise settles once the attempt and its retention pass have ended. */
  attempts: jest.SpiedFunction<(accepted: unknown) => Promise<void>>;
  healthStatus: { startup: string; startupError: string | null };
  /** Resolves when startup cleanup has finished, which the catch-up waits for. */
  startupSettled: { resolve: () => void };
  errorLog: jest.SpiedFunction<typeof Logger.prototype.error>;
  warnLog: jest.SpiedFunction<typeof Logger.prototype.warn>;
}

async function makeHarness(
  options: {
    stored?: StoredBackupSettings | Error;
    enabled?: boolean;
    recovery?: RecoveryHold;
    completeSince?: boolean | Error;
    settledAtStart?: boolean;
  } = {},
): Promise<Harness> {
  const stored = {
    current: options.stored ?? {
      state: 'valid' as const,
      settings: { ...BACKUP_SETTINGS_DEFAULTS },
    },
  };
  const completeSince = { current: options.completeSince ?? true };
  const healthStatus = {
    startup: 'ready',
    startupError: null,
  };
  const settings = {
    readStored: jest.fn<() => Promise<StoredBackupSettings>>(async () => {
      if (stored.current instanceof Error) throw stored.current;
      return stored.current;
    }),
    // Mirrors BackupSettingsService.update: an invalid save is rejected and nothing is stored.
    update: jest.fn<(...args: unknown[]) => Promise<BackupSettingsValues>>(
      async (input: unknown) => {
        const validation = validateBackupSettings(input);
        if (!validation.ok || !validation.settings)
          throw new BadRequestException('Backup settings are invalid');
        stored.current = {
          state: 'valid',
          settings: { ...validation.settings },
        };
        return validation.settings;
      },
    ),
  };
  // A real Backup service harness supplies the start operation, so the scheduled path goes through exactly what
  // "Back up now" runs.
  const backupHarness = await makeReadyHarness();
  const backupStart = jest.fn<(...args: unknown[]) => Promise<unknown>>(
    async (...args: unknown[]) => backupHarness.service.start(args[0] as any),
  );
  let resolveSettled: () => void = () => undefined;
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  if (options.settledAtStart !== false) resolveSettled();
  const backups = {
    getStatus: () => ({
      ...healthStatus,
      recoveryHold:
        options.recovery ??
        loadRecoveryHold({ BACKUP_RECOVERY_ENVIRONMENT: 'false' }),
    }),
    start: backupStart,
    whenStartupSettled: () => settled,
    hasCompleteBackupSince: jest.fn<(at: Date) => Promise<boolean>>(
      async () => {
        if (completeSince.current instanceof Error) throw completeSince.current;
        return completeSince.current;
      },
    ),
  };

  const registry = new SchedulerRegistry();
  const schedule = new BackupScheduleService(
    settings as unknown as BackupSettingsService,
    backups as any,
    registry,
    options.enabled ?? true,
  );
  return {
    schedule,
    stored,
    completeSince,
    hasSince: backups.hasCompleteBackupSince,
    settingsUpdate: settings.update,
    backupStart,
    registry,
    backupHarness,
    // BackupService exposes no completion signal, so the test observes the private attempt runner directly.
    attempts: jest.spyOn(backupHarness.service as any, 'execute') as any,
    healthStatus,
    startupSettled: { resolve: resolveSettled },
    errorLog: jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined),
    warnLog: jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined),
  };
}

/** Lets the one Backup that is held open run to its end, and waits for the attempt itself to settle. */
async function finishRunningBackup(
  h: Harness,
  release: () => void,
): Promise<void> {
  expect(h.attempts).toHaveBeenCalledTimes(1);
  const attempt = h.attempts.mock.results[0].value;
  release();
  const realTimers =
    jest.requireActual<typeof import('node:timers')>('node:timers');
  let timer: ReturnType<typeof realTimers.setTimeout> | undefined;
  const stuck = new Promise<never>((_, reject) => {
    timer = realTimers.setTimeout(
      () =>
        reject(
          new Error(
            `The Backup attempt did not finish within ${ATTEMPT_FINISH_MS} ms of real time`,
          ),
        ),
      ATTEMPT_FINISH_MS,
    );
  });
  try {
    await Promise.race([attempt, stuck]);
  } finally {
    realTimers.clearTimeout(timer);
  }
  expect(h.backupHarness.service.getStatus().running).toBeNull();
}

describe('BackupScheduleService (#2112)', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: START });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('the daily run', () => {
    it('schedules the next run at the configured Backup time in Malaysia time, and reports it', async () => {
      const h = await makeHarness();
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;

      expect(h.schedule.getSchedulingStatus()).toEqual({
        state: 'scheduled',
        backupTime: '02:00',
        nextRunAt: '2026-11-28T18:00:00.000Z',
      });
      expect(h.registry.doesExist('timeout', BACKUP_SCHEDULE_TIMER)).toBe(true);
      await h.schedule.onModuleDestroy();
    });

    it('starts a scheduled Backup through the same start operation at the time, and re-arms for the next day', async () => {
      const h = await makeHarness();
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;

      await jest.advanceTimersByTimeAsync(HOUR - MINUTE);
      expect(h.backupStart).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(MINUTE);
      expect(h.backupStart).toHaveBeenCalledTimes(1);
      expect(h.backupStart).toHaveBeenCalledWith({ kind: 'scheduled' });
      expect(h.schedule.getSchedulingStatus()).toMatchObject({
        nextRunAt: '2026-11-29T18:00:00.000Z',
      });
      await h.schedule.onModuleDestroy();
    });

    it('fires once per occurrence, never twice for the same one', async () => {
      const h = await makeHarness();
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;
      await jest.advanceTimersByTimeAsync(HOUR + MINUTE);
      expect(h.backupStart).toHaveBeenCalledTimes(1);
      await h.schedule.onModuleDestroy();
    });

    it('arms midnight in Malaysia for a 00:00 Backup time, under a non-Malaysian process clock', async () => {
      const h = await makeHarness({
        stored: {
          state: 'valid',
          settings: { ...BACKUP_SETTINGS_DEFAULTS, backupTime: '00:00' },
        },
      });
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;
      // The clock reads 01:00 Malaysia on 29 Nov, so today's midnight has passed: the next is 00:00 on 30 Nov (16:00 UTC on 29 Nov).
      expect(h.schedule.getSchedulingStatus()).toMatchObject({
        nextRunAt: '2026-11-29T16:00:00.000Z',
      });
      await h.schedule.onModuleDestroy();
    });
  });

  describe('catch-up on startup (#2112)', () => {
    it('takes one catch-up Backup when no complete Backup exists since the most recent occurrence', async () => {
      const h = await makeHarness({ completeSince: false });
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;

      expect(h.backupStart).toHaveBeenCalledTimes(1);
      expect(h.backupStart).toHaveBeenCalledWith({ kind: 'scheduled' });
      await h.schedule.onModuleDestroy();
    });

    it('takes no catch-up when a complete Backup exists since the occurrence, for example a manual one', async () => {
      const h = await makeHarness({ completeSince: true });
      const logLog = jest
        .spyOn(Logger.prototype, 'log')
        .mockImplementation(() => undefined);
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;
      expect(h.backupStart).not.toHaveBeenCalled();
      // The decision is logged even when it takes nothing, so the gate can wait for it.
      expect(logLog).toHaveBeenCalledWith(
        expect.stringContaining('Catch-up not needed'),
      );
      await h.schedule.onModuleDestroy();
    });

    it('asks storage about the most recent occurrence at or before now', async () => {
      const h = await makeHarness({ completeSince: true });
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;
      // 01:00 Malaysia on 29 Nov: the latest 02:00 occurrence was 18:00 UTC on 27 Nov.
      expect(h.hasSince).toHaveBeenCalledWith(
        new Date('2026-11-27T18:00:00.000Z'),
      );
      await h.schedule.onModuleDestroy();
    });

    it('takes the catch-up only after startup cleanup has settled', async () => {
      const h = await makeHarness({
        completeSince: false,
        settledAtStart: false,
      });
      await h.schedule.onApplicationBootstrap();
      await jest.advanceTimersByTimeAsync(0);
      expect(h.backupStart).not.toHaveBeenCalled();

      h.startupSettled.resolve();
      await h.schedule.catchUpOnStartup;
      expect(h.backupStart).toHaveBeenCalledTimes(1);
      await h.schedule.onModuleDestroy();
    });

    it('does not retry a failed catch-up before the next occurrence or the next start', async () => {
      const h = await makeHarness({ completeSince: false });
      h.backupStart.mockImplementationOnce(async () => {
        throw new ServiceUnavailableException('Backup storage is unavailable');
      });
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;
      expect(h.backupStart).toHaveBeenCalledTimes(1);

      await jest.advanceTimersByTimeAsync(HOUR);
      expect(h.backupStart).toHaveBeenCalledTimes(2);
      expect(h.backupStart).toHaveBeenLastCalledWith({ kind: 'scheduled' });
      await h.schedule.onModuleDestroy();
    });

    it('checks the occurrence of the Backup time stored at startup, after a restart that follows a time change', async () => {
      const changed = {
        state: 'valid' as const,
        settings: { ...BACKUP_SETTINGS_DEFAULTS, backupTime: '19:00' },
      };
      const missed = await makeHarness({
        stored: changed,
        completeSince: false,
      });
      await missed.schedule.onApplicationBootstrap();
      await missed.schedule.catchUpOnStartup;
      // 01:00 Malaysia on 29 Nov: the latest 19:00 occurrence was 11:00 UTC on 28 Nov, not the 02:00 one.
      expect(missed.hasSince).toHaveBeenCalledWith(
        new Date('2026-11-28T11:00:00.000Z'),
      );
      expect(missed.backupStart).toHaveBeenCalledTimes(1);
      await missed.schedule.onModuleDestroy();

      const satisfied = await makeHarness({
        stored: changed,
        completeSince: true,
      });
      await satisfied.schedule.onApplicationBootstrap();
      await satisfied.schedule.catchUpOnStartup;
      expect(satisfied.backupStart).not.toHaveBeenCalled();
      await satisfied.schedule.onModuleDestroy();
    });

    it('keeps a missed occurrence for its catch-up after a retention-only save', async () => {
      const h = await makeHarness({
        completeSince: false,
        settledAtStart: false,
      });
      await h.schedule.onApplicationBootstrap();
      await h.schedule.updateSettings(
        { ...BACKUP_SETTINGS_DEFAULTS, retentionDailyCount: 9 },
        { userId: 'a' },
      );
      expect(h.backupStart).not.toHaveBeenCalled();

      h.startupSettled.resolve();
      await h.schedule.catchUpOnStartup;
      // A retention save leaves the 02:00 occurrence unchanged, and it is still unsatisfied, so it gets its catch-up.
      expect(h.hasSince).toHaveBeenCalledWith(
        new Date('2026-11-27T18:00:00.000Z'),
      );
      expect(h.backupStart).toHaveBeenCalledTimes(1);
      await h.schedule.onModuleDestroy();
    });

    it('takes one catch-up across repeated starts: a later start finds the catch-up Backup and takes none', async () => {
      const h = await makeHarness({ completeSince: false });
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;
      expect(h.backupStart).toHaveBeenCalledTimes(1);
      await h.schedule.onModuleDestroy();

      // The catch-up Backup is now in storage, so the next start (a restart) finds the occurrence satisfied.
      h.completeSince.current = true;
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;
      expect(h.backupStart).toHaveBeenCalledTimes(1);
      await h.schedule.onModuleDestroy();
    });

    it('takes no catch-up when Backup storage cannot be read, and never treats it as empty', async () => {
      const h = await makeHarness({ completeSince: new Error('EACCES') });
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;
      expect(h.backupStart).not.toHaveBeenCalled();
      expect(h.warnLog).toHaveBeenCalledWith(
        expect.stringContaining('could not be read'),
      );
      await h.schedule.onModuleDestroy();
    });

    it('takes no catch-up under invalid settings or a recovery hold', async () => {
      const invalid = await makeHarness({
        stored: { state: 'missing' },
        completeSince: false,
      });
      await invalid.schedule.onApplicationBootstrap();
      await invalid.schedule.catchUpOnStartup;
      expect(invalid.backupStart).not.toHaveBeenCalled();

      const held = await makeHarness({
        recovery: loadRecoveryHold({ BACKUP_RECOVERY_ENVIRONMENT: 'true' }),
        completeSince: false,
      });
      await held.schedule.onApplicationBootstrap();
      await held.schedule.catchUpOnStartup;
      expect(held.backupStart).not.toHaveBeenCalled();
    });

    it('takes no catch-up when scheduled runs are off in this environment', async () => {
      const h = await makeHarness({ enabled: false, completeSince: false });
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;
      expect(h.backupStart).not.toHaveBeenCalled();
    });
  });

  describe('recovery environment (#2113)', () => {
    it('never arms scheduling, reads no settings, and reports the hold with its reason', async () => {
      const h = await makeHarness({
        recovery: loadRecoveryHold({ BACKUP_RECOVERY_ENVIRONMENT: 'true' }),
      });

      await h.schedule.reconcile();

      expect(h.schedule.getSchedulingStatus()).toMatchObject({
        state: 'unavailable',
      });
      expect(
        (h.schedule.getSchedulingStatus() as { reason: string }).reason,
      ).toContain('recovery environment');
      expect(h.registry.doesExist('timeout', BACKUP_SCHEDULE_TIMER)).toBe(
        false,
      );
      expect(h.backupStart).not.toHaveBeenCalled();
    });

    it('does not fire a scheduled Backup in a recovery environment, even at the Backup time', async () => {
      const h = await makeHarness({
        recovery: loadRecoveryHold({ BACKUP_RECOVERY_ENVIRONMENT: 'true' }),
      });
      await h.schedule.reconcile();
      await jest.advanceTimersByTimeAsync(2 * HOUR);
      expect(h.backupStart).not.toHaveBeenCalled();
    });

    it('arms scheduling once the operator allows it, and only then', async () => {
      const h = await makeHarness({
        recovery: loadRecoveryHold({
          BACKUP_RECOVERY_ENVIRONMENT: 'true',
          BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION: 'true',
        }),
      });

      await h.schedule.reconcile();

      expect(h.schedule.getSchedulingStatus()).toMatchObject({
        state: 'scheduled',
        backupTime: '02:00',
      });
      expect(h.registry.doesExist('timeout', BACKUP_SCHEDULE_TIMER)).toBe(true);
      await h.schedule.onModuleDestroy();
    });
  });

  describe('settings changed between arming and firing (#2112)', () => {
    it('does not start a scheduled Backup when the stored settings became invalid after arming, and stops scheduling', async () => {
      const h = await makeHarness();
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;
      h.stored.current = {
        state: 'invalid',
        errors: [{ field: 'backupTime', message: 'bad' }],
        values: {},
      };

      await jest.advanceTimersByTimeAsync(HOUR + MINUTE);
      expect(h.backupStart).not.toHaveBeenCalled();
      expect(h.schedule.getSchedulingStatus()).toMatchObject({
        state: 'unavailable',
      });
    });

    it('uses the Backup time stored at firing for the next run when it changed after arming', async () => {
      const h = await makeHarness();
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;
      h.stored.current = {
        state: 'valid',
        settings: { ...BACKUP_SETTINGS_DEFAULTS, backupTime: '03:00' },
      };

      await jest.advanceTimersByTimeAsync(HOUR + MINUTE);
      expect(h.backupStart).toHaveBeenCalledTimes(1);
      // The run at 18:00 UTC was armed for 02:00; the next is 03:00 Malaysia time, 19:00 UTC.
      expect(h.schedule.getSchedulingStatus()).toMatchObject({
        backupTime: '03:00',
        nextRunAt: '2026-11-28T19:00:00.000Z',
      });
      await h.schedule.onModuleDestroy();
    });
  });

  describe('invalid or missing stored settings', () => {
    it('stops scheduling for invalid stored settings, names the fields, and logs an error', async () => {
      const h = await makeHarness({
        stored: {
          state: 'invalid',
          errors: [{ field: 'backupTime', message: 'bad' }],
          values: { backupTime: '25:00' },
        },
      });
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;

      expect(h.schedule.getSchedulingStatus()).toEqual({
        state: 'unavailable',
        reason:
          'Stored Backup settings are invalid (backupTime). Save valid settings to resume scheduling.',
      });
      expect(h.errorLog).toHaveBeenCalledWith(
        expect.stringContaining('backupTime'),
      );
      expect(h.registry.doesExist('timeout', BACKUP_SCHEDULE_TIMER)).toBe(
        false,
      );
      await h.schedule.onModuleDestroy();
    });

    it('stops scheduling when the settings row is missing, and never creates defaults', async () => {
      const h = await makeHarness({ stored: { state: 'missing' } });
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;
      expect(h.schedule.getSchedulingStatus()).toMatchObject({
        state: 'unavailable',
      });
      expect(h.settingsUpdate).not.toHaveBeenCalled();
    });

    it('stops scheduling when the settings cannot be read, rather than assuming defaults', async () => {
      const h = await makeHarness({ stored: new Error('connection reset') });
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;
      expect(h.schedule.getSchedulingStatus()).toMatchObject({
        state: 'unavailable',
      });
      expect(h.registry.doesExist('timeout', BACKUP_SCHEDULE_TIMER)).toBe(
        false,
      );
    });

    it('does not schedule when scheduled runs are disabled for this environment', async () => {
      const h = await makeHarness({ enabled: false });
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;
      expect(h.schedule.getSchedulingStatus()).toEqual({
        state: 'unavailable',
        reason: 'scheduled Backups are turned off in this environment',
      });
    });

    it('still starts a manual Backup through the real start operation while the stored settings are invalid', async () => {
      const h = await makeHarness({ stored: { state: 'missing' } });
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;

      await expect(
        h.backupStart({ kind: 'manual', userId: 'admin-1', username: 'admin' }),
      ).resolves.toMatchObject({
        attemptId: expect.any(String),
      });
    });
  });

  describe('saving settings (#2112)', () => {
    it('resumes scheduling on a valid save with no restart, and starts no Backup by itself', async () => {
      const h = await makeHarness({
        stored: { state: 'missing' },
        completeSince: true,
      });
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;
      expect(h.schedule.getSchedulingStatus()).toMatchObject({
        state: 'unavailable',
      });

      await h.schedule.updateSettings(
        { ...BACKUP_SETTINGS_DEFAULTS, backupTime: '19:00' },
        { userId: 'admin-1', username: 'admin' },
      );

      expect(h.schedule.getSchedulingStatus()).toEqual({
        state: 'scheduled',
        backupTime: '19:00',
        nextRunAt: '2026-11-29T11:00:00.000Z',
      });
      expect(h.backupStart).not.toHaveBeenCalled();
      await h.schedule.onModuleDestroy();
    });

    it('re-arms an earlier later-today time, and never starts a Backup for the change', async () => {
      const h = await makeHarness();
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;

      await h.schedule.updateSettings(
        { ...BACKUP_SETTINGS_DEFAULTS, backupTime: '23:00' },
        { userId: 'a' },
      );

      expect(h.schedule.getSchedulingStatus()).toMatchObject({
        nextRunAt: '2026-11-29T15:00:00.000Z',
      });
      expect(h.backupStart).not.toHaveBeenCalled();
      await h.schedule.onModuleDestroy();
    });

    it('re-arms a time already passed today for the first occurrence strictly after now', async () => {
      const h = await makeHarness();
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;

      // 00:30 Malaysia has passed on 29 Nov (the clock reads 01:00), so the next run is 00:30 on 30 Nov.
      await h.schedule.updateSettings(
        { ...BACKUP_SETTINGS_DEFAULTS, backupTime: '00:30' },
        { userId: 'a' },
      );

      expect(h.schedule.getSchedulingStatus()).toMatchObject({
        nextRunAt: '2026-11-29T16:30:00.000Z',
      });
      expect(h.backupStart).not.toHaveBeenCalled();
      await h.schedule.onModuleDestroy();
    });

    it('moves an armed schedule to the new time without a restart', async () => {
      const h = await makeHarness();
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;
      await h.schedule.updateSettings(
        { ...BACKUP_SETTINGS_DEFAULTS, backupTime: '19:00' },
        { userId: 'a' },
      );
      expect(h.registry.doesExist('timeout', BACKUP_SCHEDULE_TIMER)).toBe(true);
      expect(h.schedule.getSchedulingStatus()).toMatchObject({
        backupTime: '19:00',
        nextRunAt: '2026-11-29T11:00:00.000Z',
      });
      await h.schedule.onModuleDestroy();
    });

    it('leaves a running Backup alone when settings are saved, and starts no second Backup', async () => {
      const h = await makeHarness();
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;
      // Start the manual run 5 minutes before the Backup time, as the overlap tests do.
      await jest.advanceTimersByTimeAsync(55 * MINUTE);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      h.backupHarness.postgresClient.check.mockImplementation(async () => {
        await gate;
        return { state: 'compatible', clientMajor: 19, serverMajor: 19 };
      });
      await h.backupHarness.service.start({
        kind: 'manual',
        userId: 'admin-1',
      });
      const startsBefore = h.backupStart.mock.calls.length;

      await h.schedule.updateSettings(
        { ...BACKUP_SETTINGS_DEFAULTS, backupTime: '19:00' },
        { userId: 'a' },
      );

      expect(h.backupHarness.service.getStatus().running).not.toBeNull();
      expect(h.backupStart).toHaveBeenCalledTimes(startsBefore);
      expect(h.schedule.getSchedulingStatus()).toMatchObject({
        backupTime: '19:00',
      });
      await finishRunningBackup(h, release);
      expect(h.backupHarness.service.getStatus().lastAttempt?.result).toBe(
        'succeeded',
      );
      await h.schedule.onModuleDestroy();
    });

    it('rejects an invalid save and leaves scheduling as it was', async () => {
      const h = await makeHarness();
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;
      const before = h.schedule.getSchedulingStatus();

      await expect(
        h.schedule.updateSettings(
          { ...BACKUP_SETTINGS_DEFAULTS, backupTime: '24:00' },
          { userId: 'a' },
        ),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(h.schedule.getSchedulingStatus()).toEqual(before);
      await h.schedule.onModuleDestroy();
    });
  });

  describe('overlap', () => {
    it('skips a scheduled run that lands while a manual Backup is still running on the real lock', async () => {
      const h = await makeHarness();
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;
      // Start the manual run 5 minutes before the Backup time, so its 20-minute hard timeout is not reached first.
      await jest.advanceTimersByTimeAsync(55 * MINUTE);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      h.backupHarness.postgresClient.check.mockImplementation(async () => {
        await gate;
        return { state: 'compatible', clientMajor: 19, serverMajor: 19 };
      });
      await h.backupHarness.service.start({
        kind: 'manual',
        userId: 'admin-1',
      });

      await jest.advanceTimersByTimeAsync(5 * MINUTE + 1);
      expect(h.warnLog).toHaveBeenCalledWith(
        expect.stringContaining('already running'),
      );
      expect(h.backupHarness.service.getStatus().running).not.toBeNull();

      await finishRunningBackup(h, release);
      expect(h.backupHarness.service.getStatus().lastAttempt?.result).toBe(
        'succeeded',
      );
      // The skipped run was not queued: the next scheduled start is the next day's Backup time.
      expect(h.schedule.getSchedulingStatus()).toMatchObject({
        nextRunAt: '2026-11-29T18:00:00.000Z',
      });
      await h.schedule.onModuleDestroy();
    });

    it('skips a scheduled run that would overlap a running Backup, without queueing it', async () => {
      const h = await makeHarness();
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;
      h.backupStart.mockImplementationOnce(async () => {
        throw new ConflictException('A Backup is already running');
      });

      await jest.advanceTimersByTimeAsync(HOUR + MINUTE);
      expect(h.backupStart).toHaveBeenCalledTimes(1);
      expect(h.warnLog).toHaveBeenCalledWith(
        expect.stringContaining('skipped'),
      );

      // Nothing is queued: the next call comes only at the next day's Backup time.
      await jest.advanceTimersByTimeAsync(23 * HOUR);
      expect(h.backupStart).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(HOUR);
      expect(h.backupStart).toHaveBeenCalledTimes(2);
      await h.schedule.onModuleDestroy();
    });

    it('skips a scheduled run while startup is still in progress and keeps the schedule', async () => {
      const h = await makeHarness();
      await h.schedule.onApplicationBootstrap();
      await h.schedule.catchUpOnStartup;
      h.backupStart.mockImplementationOnce(async () => {
        throw new ServiceUnavailableException('Backups are starting');
      });
      await jest.advanceTimersByTimeAsync(HOUR + MINUTE);
      expect(h.schedule.getSchedulingStatus()).toMatchObject({
        state: 'scheduled',
        nextRunAt: '2026-11-29T18:00:00.000Z',
      });
      await h.schedule.onModuleDestroy();
    });
  });
});
