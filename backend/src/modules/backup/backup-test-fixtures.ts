import { afterEach, jest } from '@jest/globals';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CompanySettings } from '../../database/entities/company-settings.entity';
import { PrintSettings } from '../../database/entities/print-settings.entity';
import { readDatabaseTlsPolicy } from '../../config/database-tls';
import { BackupConfig, loadRecoveryHold, RecoveryHold } from './backup.config';
import {
  BackupService,
  BackupServiceOptions,
  type BackupStartAccepted,
} from './backup.service';
import { BACKUP_SETTINGS_DEFAULTS } from './backup-settings';
import type { StoredBackupSettings } from './backup-settings.service';
import { ScriptedProcessRunner } from './scripted-process-runner';
import { ARCHIVE_NAME, buildManifest, MANIFEST_NAME } from './backup-manifest';
import { createHash } from 'node:crypto';

export const APP_ROLE = 'erp_app';
export const DB_PASSWORD = 'db-password-never-in-output';

/**
 * Real time for an attempt's file I/O (about five fsyncs) to settle: observed at 0.1 s on an idle disk,
 * 0.55 s with 100 ms per fsync (#2141). 4 s allows about 0.8 s per fsync within Jest's 5 s hook timeout.
 */
export const ATTEMPT_FINISH_MS = 4000;
const realTimers =
  jest.requireActual<typeof import('node:timers')>('node:timers');

type TrackedAttempt = {
  id: string;
  settled: boolean;
  done: Promise<void>;
  failure?: unknown;
};
const harnesses: Array<{
  root: string;
  attempts: TrackedAttempt[];
  remove: () => void;
}> = [];

/** Also callable by lifecycle regression tests; normal consumers use the automatically registered hook. */
export async function settleAndCleanupHarnesses(
  maxMs = ATTEMPT_FINISH_MS,
): Promise<void> {
  const owned = harnesses.splice(0);
  const errors: unknown[] = [];
  let timer: ReturnType<typeof realTimers.setTimeout> | undefined;
  try {
    const finished = Promise.all(
      owned.flatMap((h) => h.attempts.map((attempt) => attempt.done)),
    );
    await Promise.race([
      finished,
      new Promise<void>((resolve) => {
        timer = realTimers.setTimeout(resolve, maxMs);
      }),
    ]);
    for (const h of owned) {
      for (const attempt of h.attempts) {
        if (!attempt.settled) {
          errors.push(
            new Error(
              `Backup attempt ${attempt.id} in ${h.root} did not settle within ${maxMs} ms of real time`,
            ),
          );
        } else if (attempt.failure !== undefined) {
          errors.push(
            new Error(`Backup attempt ${attempt.id} in ${h.root} rejected`, {
              cause: attempt.failure,
            }),
          );
        }
      }
    }
  } finally {
    realTimers.clearTimeout(timer);
    // Try every root even if one removal fails. Jest reports hook failures alongside the original test failure.
    for (const h of owned) {
      try {
        h.remove();
      } catch (error) {
        errors.push(error);
      }
    }
  }
  if (errors.length)
    throw new AggregateError(errors, errors.map(String).join('\n'));
}

afterEach(() => settleAndCleanupHarnesses());

type AnyFn = (...args: any[]) => any;

/** Test-scoped: create harnesses per test, never in beforeAll or at module initialization. */
export interface Harness {
  root: string;
  /** The Backup storage directory: a real directory inside the test root (#2111). */
  storageDir: string;
  /** The shared parent of this harness's plaintext staging, inside its own temporary root. */
  stagingParent: string;
  uploadsDir: string;
  runner: ScriptedProcessRunner;
  postgresClient: { getStatus: jest.Mock<AnyFn>; check: jest.Mock<AnyFn> };
  auditLog: { log: jest.Mock<AnyFn> };
  /** The stored settings read by retention and scheduling. Defaults to valid settings. */
  settings: { readStored: jest.Mock<AnyFn> };
  service: BackupService;
  options: BackupServiceOptions;
  /** Defers removal while an attempt is pending; the shared lifecycle hook owns final settlement and cleanup. */
  cleanup: () => void;
}

export function makeConfig(storageDir: string): BackupConfig {
  return { storageDir };
}

/** Just enough of DataSource for the snapshot transaction and the logo reads. */
export function fakeDataSource(
  companyRows: Array<{ logoUrl: string | null }> = [
    { logoUrl: '/uploads/logos/logo.png' },
  ],
  printRows: Array<{ logoUrl: string | null }> = [{ logoUrl: null }],
) {
  const queryRunner = {
    isTransactionActive: false,
    connect: async () => undefined,
    startTransaction: async () => {
      queryRunner.isTransactionActive = true;
    },
    query: async (sql: string) =>
      sql.includes('pg_export_snapshot') ? [{ id: '00000003-0000001B-1' }] : [],
    commitTransaction: async () => {
      queryRunner.isTransactionActive = false;
    },
    rollbackTransaction: async () => {
      queryRunner.isTransactionActive = false;
    },
    release: async () => undefined,
    manager: {
      find: async (entity: unknown) =>
        entity === CompanySettings
          ? companyRows
          : entity === PrintSettings
            ? printRows
            : [],
    },
  };
  return { createQueryRunner: () => queryRunner } as any;
}

export function makeHarness(
  overrides: Partial<
    Pick<BackupServiceOptions, 'timeoutMs' | 'now' | 'tls'>
  > & {
    versionState?: 'compatible' | 'mismatch' | 'unavailable';
    dataSource?: unknown;
    stored?: StoredBackupSettings;
    recovery?: RecoveryHold;
    release?: BackupServiceOptions['release'];
    /** Use the given configuration instead of the default, for example to test a missing storage path. */
    config?: BackupServiceOptions['config'];
  } = {},
): Harness {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-test-'));
  const attempts: TrackedAttempt[] = [];
  const remove = () => fs.rmSync(root, { recursive: true, force: true });
  // Register immediately: even construction or startup failures still own this root.
  harnesses.push({ root, attempts, remove });
  const storageDir = path.join(root, 'storage');
  // Each harness stages under its own directory, passed in explicitly, so no test changes process-wide state.
  fs.mkdirSync(storageDir, { mode: 0o700 });
  const uploadsDir = path.join(root, 'uploads');
  // A deployment has an uploads directory. Tests that need it missing remove it.
  fs.mkdirSync(uploadsDir, { recursive: true });
  const runner = new ScriptedProcessRunner();
  const versionStatus =
    overrides.versionState === 'mismatch'
      ? { state: 'mismatch' as const, clientMajor: 18, serverMajor: 19 }
      : overrides.versionState === 'unavailable'
        ? { state: 'unavailable' as const, reason: 'pg_dump could not run' }
        : { state: 'compatible' as const, clientMajor: 19, serverMajor: 19 };
  const postgresClient = {
    getStatus: jest.fn<AnyFn>(() => versionStatus),
    check: jest.fn<AnyFn>(async () => versionStatus),
  };
  const auditLog = { log: jest.fn<AnyFn>(async () => undefined) };
  const stored: StoredBackupSettings = overrides.stored ?? {
    state: 'valid',
    settings: { ...BACKUP_SETTINGS_DEFAULTS },
  };
  const settings = { readStored: jest.fn<AnyFn>(async () => stored) };
  const stagingParent = path.join(root, 'staging');
  const options: BackupServiceOptions = {
    config: overrides.config ?? makeConfig(storageDir),
    stagingParent,
    runner,
    toolEnv: { PATH: process.env.PATH },
    // Tests run without database TLS, which is the plaintext shape every gate uses.
    tls: overrides.tls ?? readDatabaseTlsPolicy(() => undefined),
    appRole: APP_ROLE,
    uploadsDir,
    release: overrides.release ?? {
      version: '1.2.3',
      status: 'released',
      configurationError: null,
    },
    timeoutMs: overrides.timeoutMs,
    // A test host is a normal production host unless a test says otherwise (#2113).
    recovery:
      overrides.recovery ??
      loadRecoveryHold({ BACKUP_RECOVERY_ENVIRONMENT: 'false' }),
    now: overrides.now,
  };
  const service = new BackupService(
    options,
    (overrides.dataSource ?? fakeDataSource()) as any,
    postgresClient as any,
    auditLog as any,
    settings as any,
  );
  // A plain wrapper survives restoreAllMocks and can itself be observed by the schedule spec's spy.
  const observed = service as unknown as {
    execute: (accepted: BackupStartAccepted) => Promise<void>;
  };
  const execute = observed.execute.bind(service);
  observed.execute = (accepted) => {
    const promise = execute(accepted);
    const attempt: TrackedAttempt = {
      id: accepted.attemptId,
      settled: false,
      done: Promise.resolve(),
    };
    attempt.done = promise.then(
      () => {
        attempt.settled = true;
      },
      (error: unknown) => {
        attempt.settled = true;
        attempt.failure = error;
      },
    );
    attempts.push(attempt);
    return promise;
  };
  return {
    root,
    storageDir,
    stagingParent,
    uploadsDir,
    runner,
    postgresClient,
    auditLog,
    settings,
    service,
    options,
    // Existing callers may request cleanup before the actual attempt promise settles. The hook owns that case.
    cleanup: () => {
      if (attempts.every((attempt) => attempt.settled)) remove();
    },
  };
}

/**
 * Writes a complete Backup straight into Backup storage: its archive and a manifest that matches it. Used to set up
 * listing and retention without running an attempt. Modes match what an attempt writes.
 */
export function seedBackup(
  storageDir: string,
  recoveryPoint: string,
  release = '1.2.3',
): void {
  const archive = Buffer.from(`ciphertext-${recoveryPoint}`);
  const manifest = buildManifest({
    recoveryPoint,
    release,
    serverMajor: 19,
    clientMajor: 19,
    archiveSize: archive.length,
    archiveSha256: createHash('sha256').update(archive).digest('hex'),
  });
  const dir = path.join(storageDir, recoveryPoint);
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, ARCHIVE_NAME), archive, { mode: 0o600 });
  fs.writeFileSync(
    path.join(dir, MANIFEST_NAME),
    `${JSON.stringify(manifest, null, 2)}\n`,
    { mode: 0o600 },
  );
}

/**
 * Waits until the service is idle. It returns as soon as the attempt ends, so the bound only matters on a slow or
 * loaded machine, where parallel test files can delay a real attempt.
 */
export async function waitForIdle(
  service: BackupService,
  maxMs = 20000,
): Promise<void> {
  const deadline = Date.now() + maxMs;
  while (service.getStatus().running && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Polls until a condition holds. */
export async function waitFor(
  condition: () => boolean,
  maxMs = 5000,
): Promise<void> {
  const deadline = Date.now() + maxMs;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A harness whose startup preparation has completed, as after onApplicationBootstrap. */
export async function makeReadyHarness(
  overrides: Parameters<typeof makeHarness>[0] = {},
): Promise<Harness> {
  const harness = makeHarness(overrides);
  await harness.service.prepareStartup();
  return harness;
}
