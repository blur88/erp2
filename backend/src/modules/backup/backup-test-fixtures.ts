import { jest } from '@jest/globals';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CompanySettings } from '../../database/entities/company-settings.entity';
import { PrintSettings } from '../../database/entities/print-settings.entity';
import { readDatabaseTlsPolicy } from '../../config/database-tls';
import { BackupConfig, loadRecoveryHold, RecoveryHold } from './backup.config';
import { BackupService, BackupServiceOptions } from './backup.service';
import { BACKUP_SETTINGS_DEFAULTS } from './backup-settings';
import type { StoredBackupSettings } from './backup-settings.service';
import { ScriptedProcessRunner } from './scripted-process-runner';
import { ARCHIVE_NAME, buildManifest, MANIFEST_NAME } from './backup-manifest';
import { createHash } from 'node:crypto';

/** A syntactically valid age recipient. The private half is never needed in tests. */
export const AGE_RECIPIENT = `age1${'q'.repeat(58)}`;
export const APP_ROLE = 'erp_app';
export const DB_PASSWORD = 'db-password-never-in-output';

type AnyFn = (...args: any[]) => any;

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
  cleanup: () => void;
}

export function makeConfig(storageDir: string): BackupConfig {
  return { storageDir, ageRecipient: AGE_RECIPIENT };
}

/** Just enough of DataSource for the snapshot transaction and the logo reads. */
export function fakeDataSource(
  companyRows: Array<{ logoUrl: string | null }> = [{ logoUrl: '/uploads/logos/logo.png' }],
  printRows: Array<{ logoUrl: string | null }> = [{ logoUrl: null }],
) {
  const queryRunner = {
    isTransactionActive: false,
    connect: async () => undefined,
    startTransaction: async () => {
      queryRunner.isTransactionActive = true;
    },
    query: async (sql: string) => (sql.includes('pg_export_snapshot') ? [{ id: '00000003-0000001B-1' }] : []),
    commitTransaction: async () => {
      queryRunner.isTransactionActive = false;
    },
    rollbackTransaction: async () => {
      queryRunner.isTransactionActive = false;
    },
    release: async () => undefined,
    manager: {
      find: async (entity: unknown) => (entity === CompanySettings ? companyRows : entity === PrintSettings ? printRows : []),
    },
  };
  return { createQueryRunner: () => queryRunner } as any;
}

export function makeHarness(
  overrides: Partial<Pick<BackupServiceOptions, 'timeoutMs' | 'now' | 'tls'>> & {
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
  const stored: StoredBackupSettings = overrides.stored ?? { state: 'valid', settings: { ...BACKUP_SETTINGS_DEFAULTS } };
  const settings = { readStored: jest.fn<AnyFn>(async () => stored) };
  const stagingParent = path.join(root, 'staging');
  const options: BackupServiceOptions = {
    config: overrides.config ?? { configured: true, config: makeConfig(storageDir), missing: [], invalid: [] },
    stagingParent,
    runner,
    toolEnv: { PATH: process.env.PATH },
    // Tests run without database TLS, which is the plaintext shape every gate uses.
    tls: overrides.tls ?? readDatabaseTlsPolicy(() => undefined),
    appRole: APP_ROLE,
    uploadsDir,
    release: overrides.release ?? { version: '1.2.3', status: 'released', configurationError: null },
    timeoutMs: overrides.timeoutMs,
    // A test host is a normal production host unless a test says otherwise (#2113).
    recovery: overrides.recovery ?? loadRecoveryHold({ BACKUP_RECOVERY_ENVIRONMENT: 'false' }),
    now: overrides.now,
  };
  const service = new BackupService(
    options,
    (overrides.dataSource ?? fakeDataSource()) as any,
    postgresClient as any,
    auditLog as any,
    settings as any,
  );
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
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

/**
 * Writes a complete Backup straight into Backup storage: its archive and a manifest that matches it. Used to set up
 * listing and retention without running an attempt. Modes match what an attempt writes.
 */
export function seedBackup(storageDir: string, recoveryPoint: string, release = '1.2.3'): void {
  const archive = Buffer.from(`ciphertext-${recoveryPoint}`);
  const manifest = buildManifest({
    recoveryPoint,
    release,
    serverMajor: 19,
    clientMajor: 19,
    archiveSize: archive.length,
    archiveSha256: createHash('sha256').update(archive).digest('hex'),
    ageRecipient: AGE_RECIPIENT,
  });
  const dir = path.join(storageDir, recoveryPoint);
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, ARCHIVE_NAME), archive, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
}

/** Polls until the single Backup lock is free. */
/**
 * Waits until the service is idle. It returns as soon as the attempt ends, so the bound only matters on a slow or
 * loaded machine, where parallel test files can delay a real attempt.
 */
export async function waitForIdle(service: BackupService, maxMs = 20000): Promise<void> {
  const deadline = Date.now() + maxMs;
  while (service.getStatus().running && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Polls until a condition holds. */
export async function waitFor(condition: () => boolean, maxMs = 5000): Promise<void> {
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
