import * as fs from 'node:fs';
import * as path from 'node:path';
import { Logger } from '@nestjs/common';
import type { DataSource, QueryRunner } from 'typeorm';
import { CompanySettings } from '../../database/entities/company-settings.entity';
import { PrintSettings } from '../../database/entities/print-settings.entity';
import { PostgresClientStatus } from '../postgres-client/postgres-client-status.service';
import type { DatabaseTlsPolicy } from '../../config/database-tls';
import { BackupConfig } from './backup.config';
import {
  ARCHIVE_NAME,
  buildManifest,
  BackupManifest,
  formatRecoveryPoint,
  MANIFEST_NAME,
  MANIFEST_TEMP_NAME,
  parseManifest,
} from './backup-manifest';
import { createStagingDir, fsyncPath, hashFile, storageAvailability } from './backup-storage';
import { ProcessRunner } from './backup-process-runner';
import { writeLibpqTlsEnv } from './backup-postgres-tls';
import {
  BACKUP_WITHDRAW_RESERVE_MS,
  BackupStep,
  BackupStepError,
  untilAborted,
  withTimeout,
  WithdrawalUnconfirmedError,
} from './backup.types';

export interface BackupAttemptDeps {
  /** How long a failed attempt may wait for an in-flight manifest write or rename before it withdraws (#2106). */
  withdrawReserveMs: number;
  /** The shared parent of the staging directory. Unset means the system temporary directory (#2106). */
  stagingParent?: string;
  dataSource: Pick<DataSource, 'createQueryRunner'>;
  /** Re-runs the PostgreSQL major-version check and returns its status (#2110). */
  versionCheck: () => Promise<PostgresClientStatus>;
  runner: ProcessRunner;
  config: BackupConfig;
  /** Connection settings for pg_dump, pg_dumpall and pg_restore, without TLS. */
  toolEnv: NodeJS.ProcessEnv;
  /** The application's database TLS policy, written for each attempt as libpq files (database-tls.ts). */
  tls: DatabaseTlsPolicy;
  /** The clock for the Recovery point. Defaults to the system clock. */
  now?: () => Date;
  /** The application database role, which must appear in the globals. */
  appRole: string;
  /** Directory served at /uploads/, read at the time of the attempt. */
  uploadsDir: string;
  release: string;
}

export interface BackupAttemptResult {
  recoveryPoint: string;
  manifest: BackupManifest;
}

/** Read through the object: ESM named imports of built-ins are snapshots, so tests can intercept these calls. */
const fsp = fs.promises;

const LOCAL_UPLOAD_PREFIX = '/uploads/';
const SNAPSHOT_ID = /^[0-9A-F]+-[0-9A-F]+-\d+$/;
const logger = new Logger('BackupAttempt');

/**
 * Runs one Backup attempt in the spec's order (#2111). Every awaited operation settles before this function
 * returns or throws, so a caller that releases the lock afterwards knows no child process or file operation is
 * still running. A failed attempt leaves no manifest: the Backup is published only by the final rename.
 */
export async function runBackupAttempt(
  deps: BackupAttemptDeps,
  attemptId: string,
  signal: AbortSignal,
  onRecoveryPoint: (recoveryPoint: string) => void,
): Promise<BackupAttemptResult> {
  const { config, runner } = deps;
  const root = config.storageDir;
  // tar and age need only PATH. Neither is given the database connection settings (#2106).
  const commandEnv: NodeJS.ProcessEnv = { PATH: deps.toolEnv.PATH };
  const now = deps.now ?? (() => new Date());
  // Set once the snapshot is taken. Every path below the storage root is derived from it.
  let recoveryPoint = '';
  let recoveryDir = '';
  let recoveryDirCreated = false;
  /** Set just before the manifest is renamed into place: from then on the manifest may exist even if the attempt fails. */
  let manifestRequested = false;
  /** The manifest write and rename. It can still be running after the deadline has aborted the attempt (#2106). */
  let manifestWork: Promise<unknown> | null = null;
  let currentStep: BackupStep = 'storage';
  let attemptDir = '';
  /** Private plaintext staging, outside Backup storage (#2106, #2111). Removed when the attempt ends. */
  let stagingDir = '';
  let pgEnv: NodeJS.ProcessEnv = {};

  /** Runs one step. Errors leave as BackupStepError with a fixed, safe message. */
  const enter = async <T>(step: BackupStep, safeMessage: string, work: () => Promise<T>): Promise<T> => {
    currentStep = step;
    if (signal.aborted) throw abortFailure(step, signal);
    try {
      return await work();
    } catch (error) {
      if (error instanceof BackupStepError) throw error;
      if (signal.aborted) throw abortFailure(step, signal, error);
      throw new BackupStepError(step, safeMessage, error);
    }
  };

  try {
    // 1. Storage must be a writable real directory. Nothing is created here: a missing root is refused, never made.
    await enter('storage', 'Backup storage is unavailable', async () => {
      if (!storageAvailability(root).available) throw new BackupStepError('storage', 'Backup storage is unavailable');
    });

    attemptDir = await enter('prepare', 'Could not create the temporary directory', () => prepareAttemptDir(root, attemptId));
    stagingDir = await enter('prepare', 'Could not create the staging directory', () =>
      createStagingDir(root, attemptId, deps.stagingParent),
    );
    // The TLS files are secrets, so they are staged with the plaintext, never written under Backup storage.
    pgEnv = await enter('prepare', 'Could not write the database TLS files', async () => ({
      ...deps.toolEnv,
      ...(await writeLibpqTlsEnv(deps.tls, stagingDir)),
    }));

    // 2. Version check, before any dump.
    const status = await enter('version-check', 'The PostgreSQL version check could not complete', () =>
      untilAborted(deps.versionCheck(), signal),
    );
    if (status.state === 'mismatch') {
      throw new BackupStepError('version-check', 'The PostgreSQL client and server major versions do not match');
    }
    if (status.state !== 'compatible') {
      throw new BackupStepError('version-check', 'The PostgreSQL version check could not complete');
    }

    // 3 and 4. Snapshot transaction, references, and the dump inside it.
    const queryRunner = deps.dataSource.createQueryRunner();
    let references: string[] = [];
    const dumpPath = path.join(stagingDir, 'erp_db.dump');
    try {
      const snapshot = await enter('snapshot', 'Could not export a consistent database snapshot', async () => {
        // Every database call is bounded by the deadline, so none can hold the lock past it (#2106).
        await untilAborted(queryRunner.connect(), signal);
        await untilAborted(queryRunner.startTransaction('REPEATABLE READ'), signal);
        // The snapshot is taken by the first statement of the transaction, so it exists no earlier than this
        // reading. Every transaction committed before the reading is therefore in the Backup. The Recovery point is
        // this reading, not the attempt's start: it can be earlier than the snapshot, never later, so it never claims
        // data the Backup lacks. Its precision is the millisecond of the Node clock.
        const requestedAt = now();
        const rows = await untilAborted(queryRunner.query('SELECT pg_export_snapshot() AS id'), signal);
        const id = String(rows?.[0]?.id ?? '');
        if (!SNAPSHOT_ID.test(id)) throw new Error('unexpected snapshot identifier');
        return { id, requestedAt };
      });
      recoveryPoint = formatRecoveryPoint(snapshot.requestedAt);
      recoveryDir = path.join(root, recoveryPoint);
      onRecoveryPoint(recoveryPoint);

      references = await enter('snapshot', 'Could not read the upload references', () =>
        untilAborted(readUploadReferences(queryRunner), signal),
      );

      await enter('dump', 'pg_dump failed', () =>
        runner.run(
          {
            command: 'pg_dump',
            args: ['--format=custom', `--snapshot=${snapshot.id}`],
            env: pgEnv,
            stdoutPath: dumpPath,
          },
          signal,
        ),
      );

      await enter('snapshot', 'Could not close the snapshot transaction', () =>
        untilAborted(queryRunner.commitTransaction(), signal),
      );
    } finally {
      if (signal.aborted) {
        // The deadline fired while a database call may still hold the connection. Destroying the connection
        // confirms the stop, and the destroy is bounded. A destroy that also hangs is logged (#2106).
        const stopped = await withTimeout(destroyConnection(queryRunner, signal.reason), BACKUP_WITHDRAW_RESERVE_MS).then(
          () => true,
          () => false,
        );
        if (!stopped) logger.error('A database connection could not be confirmed closed after the Backup deadline');
      } else {
        if (queryRunner.isTransactionActive) {
          await withTimeout(queryRunner.rollbackTransaction(), BACKUP_WITHDRAW_RESERVE_MS).catch(() => undefined);
        }
        await withTimeout(queryRunner.release(), BACKUP_WITHDRAW_RESERVE_MS).catch(() => undefined);
      }
    }

    // 5. Globals.
    const globalsPath = path.join(stagingDir, 'globals.sql');
    await enter('globals', 'pg_dumpall --globals-only failed', () =>
      runner.run({ command: 'pg_dumpall', args: ['--globals-only'], env: pgEnv, stdoutPath: globalsPath }, signal),
    );

    // 6. Uploads archive. A missing uploads directory is acceptable only when no logo refers to it.
    const uploadsTarPath = path.join(stagingDir, 'uploads.tar');
    await enter('uploads-archive', 'Could not archive the uploads directory', async () => {
      let uploadsSource = deps.uploadsDir;
      if (!(await isDirectory(deps.uploadsDir))) {
        if (references.length > 0) {
          throw new BackupStepError('uploads-archive', 'The uploads directory is missing, but a logo refers to it');
        }
        logger.warn('The uploads directory does not exist; archiving an empty uploads set because no logo refers to it');
        uploadsSource = await makeEmptyDir(stagingDir);
      }
      await runner.run(
        { command: 'tar', args: ['-cf', '-', '-C', uploadsSource, '.'], env: commandEnv, stdoutPath: uploadsTarPath },
        signal,
      );
    });

    // 7, 8, 9. Checks.
    await enter('checks', 'A referenced upload is missing from the uploads archive', async () => {
      const listing = await runner.run(
        { command: 'tar', args: ['-tf', uploadsTarPath], env: commandEnv, captureStdout: true },
        signal,
      );
      const entries = new Set(
        listing.stdout
          .split('\n')
          .map(normaliseTarEntry)
          .filter((entry) => entry.length > 0),
      );
      const missing = references.filter((entry) => !entries.has(entry));
      if (missing.length > 0) throw new Error('reference missing from archive');
    });

    await enter('checks', 'The database dump could not be read by pg_restore', () =>
      runner.run(
        { command: 'pg_restore', args: ['--exit-on-error', '--file=/dev/null', dumpPath], env: pgEnv },
        signal,
      ),
    );

    await enter('checks', 'The application role is missing from the globals', async () => {
      const globals = await fsp.readFile(globalsPath, 'utf8');
      if (!hasRoleStatement(globals, deps.appRole)) throw new Error('role missing from globals');
    });

    // 10. Package the three parts once, then encrypt. The plaintext is removed here.
    const tarPath = path.join(stagingDir, 'backup.tar');
    await enter('encrypt', 'Could not package the backup', () =>
      runner.run(
        {
          command: 'tar',
          args: ['-cf', '-', '-C', stagingDir, 'erp_db.dump', 'globals.sql', 'uploads.tar'],
          env: commandEnv,
          stdoutPath: tarPath,
        },
        signal,
      ),
    );
    const archivePath = path.join(attemptDir, ARCHIVE_NAME);
    await enter('encrypt', 'Encryption with age failed', async () => {
      // Created with mode 0600 before age writes it, whatever the process umask.
      await fsp.writeFile(archivePath, '', { mode: 0o600 });
      await fsp.chmod(archivePath, 0o600);
      await runner.run(
        { command: 'age', args: ['-r', config.ageRecipient, '-o', archivePath, tarPath], env: commandEnv },
        signal,
      );
    });
    await removeFiles(stagingDir, ['erp_db.dump', 'globals.sql', 'uploads.tar', 'backup.tar']);

    // Recorded here; the store step must reproduce exactly these values from the final location.
    const archive = await enter('encrypt', 'Could not read the encrypted archive', () => hashFile(archivePath));

    // 11. Move the archive into the Backup's own directory. An existing directory is refused, never reused.
    await enter('store', 'Could not store the encrypted archive', async () => {
      await untilAborted(fsp.mkdir(recoveryDir, { mode: 0o700 }), signal);
      recoveryDirCreated = true;
      await fsp.chmod(recoveryDir, 0o700);
      const storedArchive = path.join(recoveryDir, ARCHIVE_NAME);
      // Bounded by the deadline like every other step, so a stalled disk cannot hold the lock (#2106).
      await untilAborted(fsp.rename(archivePath, storedArchive), signal);
      await fsyncPath(storedArchive);
      await fsyncPath(recoveryDir);

      // 12. Read the archive again from its final location and compare it with the values recorded above.
      const stored = await hashFile(storedArchive);
      if (stored.size !== archive.size || stored.sha256 !== archive.sha256) {
        throw new BackupStepError('store', 'The stored archive did not match the encrypted archive');
      }
    });

    // 13. Manifest: written under a temporary name, then renamed into place. The rename is what publishes the Backup.
    const manifest = buildManifest({
      recoveryPoint,
      release: deps.release,
      serverMajor: status.serverMajor,
      clientMajor: status.clientMajor,
      archiveSize: archive.size,
      archiveSha256: archive.sha256,
      ageRecipient: config.ageRecipient,
    });
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    const manifestPath = path.join(recoveryDir, MANIFEST_NAME);
    await enter('manifest', 'Writing the manifest failed', async () => {
      manifestRequested = true;
      // The file operations are not cancelled by the abort, so the attempt keeps their promise: a withdrawal must see
      // their final state, never a state a late rename then changes.
      manifestWork = (async () => {
        await writeFileDurable(path.join(recoveryDir, MANIFEST_TEMP_NAME), manifestText);
        await fsp.rename(path.join(recoveryDir, MANIFEST_TEMP_NAME), manifestPath);
        await fsyncPath(recoveryDir);
      })();
      await untilAborted(manifestWork, signal);
    });

    // 14. The published manifest must read back and parse, and name this Backup.
    await enter('publish', 'The manifest could not be confirmed in storage', async () => {
      const text = await fsp.readFile(manifestPath, 'utf8');
      if (parseManifest(text, recoveryPoint).manifest === null) {
        throw new BackupStepError('publish', 'The manifest could not be confirmed in storage');
      }
    });

    return { recoveryPoint, manifest };
  } catch (error) {
    // A failed attempt that reached the manifest rename must withdraw the manifest and confirm it is gone (#2106).
    // Its directory is removed only once that is confirmed, so an unconfirmed manifest is never left unlisted by accident.
    let withdrawn = true;
    if (manifestRequested) {
      // An in-flight manifest write or rename gets the withdrawal reserve to settle, so the withdrawal sees its final
      // state rather than racing it. Then the withdrawal runs, and only a confirmed absence counts as withdrawn (#2106).
      if (manifestWork) await withTimeout(manifestWork.then(() => true, () => true), deps.withdrawReserveMs).catch(() => undefined);
      withdrawn = await withdrawManifest(recoveryDir);
    }
    if (recoveryDirCreated && withdrawn) {
      await fsp.rm(recoveryDir, { recursive: true, force: true }).catch(() => undefined);
    }
    const failure = withdrawn ? error : new WithdrawalUnconfirmedError();
    if (!withdrawn) logger.error('The manifest of a failed Backup could not be confirmed removed');
    if (failure instanceof BackupStepError) throw failure;
    throw new BackupStepError(currentStep, 'Unexpected error during the Backup', failure);
  } finally {
    if (stagingDir) await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    if (attemptDir) await fsp.rm(attemptDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Upload references from the snapshot: every company and print logo that is a
 * local /uploads/ path, including soft-deleted rows, as archive entries.
 */
export async function readUploadReferences(queryRunner: QueryRunner): Promise<string[]> {
  const companies = await queryRunner.manager.find(CompanySettings, { withDeleted: true });
  const prints = await queryRunner.manager.find(PrintSettings, { withDeleted: true });
  const entries = new Set<string>();
  for (const row of [...companies, ...prints] as Array<{ logoUrl?: string | null }>) {
    const entry = referenceToEntry(row.logoUrl ?? '');
    if (entry) entries.add(entry);
  }
  return [...entries];
}

/** `/uploads/logos/a.png` -> `logos/a.png`. Null for empty or external values. */
export function referenceToEntry(logoUrl: string): string | null {
  if (!logoUrl || !logoUrl.startsWith(LOCAL_UPLOAD_PREFIX)) return null;
  const segments = logoUrl.slice(LOCAL_UPLOAD_PREFIX.length).split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new BackupStepError('snapshot', 'An upload reference is not a valid path');
  }
  return segments.join('/');
}

/** `tar -tf` prints `./logos/a.png`, and directories end in `/`. */
export function normaliseTarEntry(line: string): string {
  return line.trim().replace(/^\.\//, '').replace(/\/$/, '');
}

/** Whether pg_dumpall's globals create the role, quoted the way pg_dumpall quotes it. */
export function hasRoleStatement(globals: string, role: string): boolean {
  if (!role) return false;
  const name = /^[a-z_][a-z0-9_]*$/.test(role) ? role : `"${role.replace(/"/g, '""')}"`;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^CREATE ROLE ${escaped};$`, 'm').test(globals);
}

/**
 * Creates `<root>/.tmp/<attemptId>` (0700). `.tmp` must be a real directory when it exists: a symlink is refused,
 * so work can never be written outside Backup storage.
 */
async function prepareAttemptDir(root: string, attemptId: string): Promise<string> {
  const tmpRoot = path.join(root, '.tmp');
  const existing = await fsp.lstat(tmpRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (existing === null) {
    await fsp.mkdir(tmpRoot, { mode: 0o700 });
  } else if (!existing.isDirectory()) {
    throw new Error('.tmp is not a real directory');
  }
  const attemptDir = path.join(tmpRoot, attemptId);
  await fsp.mkdir(attemptDir, { mode: 0o700 });
  await fsp.chmod(attemptDir, 0o700);
  return attemptDir;
}

/** Writes a new file (never overwriting), mode 0600, flushed to disk. */
async function writeFileDurable(filePath: string, text: string): Promise<void> {
  const handle = await fsp.open(filePath, 'wx', 0o600);
  try {
    await handle.writeFile(text, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Destroys the pooled connection behind a query runner, so a database call that is still running is stopped.
 * TypeORM's public release() takes no error and returns a healthy connection to the pool, so this uses
 * PostgresQueryRunner's releasePostgresConnection(error), which the typings do not expose. Verified against the
 * installed typeorm version; a runner without it falls back to release().
 */
function destroyConnection(queryRunner: unknown, reason: unknown): Promise<void> {
  const runner = queryRunner as { releasePostgresConnection?: (error: unknown) => Promise<void>; release: () => Promise<void> };
  return runner.releasePostgresConnection ? runner.releasePostgresConnection(reason) : runner.release();
}

/**
 * Removes a failed attempt's manifest (and its temporary name), then confirms neither remains. Returns false when
 * absence cannot be confirmed; a failure to remove is never treated as absence.
 */
async function withdrawManifest(recoveryDir: string): Promise<boolean> {
  try {
    await fsp.rm(path.join(recoveryDir, MANIFEST_NAME), { force: true });
    await fsp.rm(path.join(recoveryDir, MANIFEST_TEMP_NAME), { force: true });
    await fsyncPath(recoveryDir);
    await fsp.lstat(path.join(recoveryDir, MANIFEST_NAME)).then(
      () => {
        throw new Error('manifest still present');
      },
      (error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      },
    );
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await fsp.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

async function makeEmptyDir(parent: string): Promise<string> {
  const dir = path.join(parent, 'empty-uploads');
  await fsp.mkdir(dir, { mode: 0o700 });
  return dir;
}

async function removeFiles(dir: string, names: string[]): Promise<void> {
  await Promise.all(names.map((name) => fsp.rm(path.join(dir, name), { force: true })));
}

function abortFailure(step: BackupStep, signal: AbortSignal, cause?: unknown): BackupStepError {
  const reason = signal.reason instanceof Error ? signal.reason.message : 'Backup was cancelled';
  return new BackupStepError(step, reason, cause);
}
