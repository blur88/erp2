import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import { Readable } from 'node:stream';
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
  archiveKeyFor,
  buildManifest,
  BackupManifest,
  formatRecoveryPoint,
  manifestKeyFor,
  MANIFEST_NAME,
} from './backup-manifest';
import { BackupStorage } from './backup-storage';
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
  dataSource: Pick<DataSource, 'createQueryRunner'>;
  /** Re-runs the PostgreSQL major-version check and returns its status (#2110). */
  versionCheck: () => Promise<PostgresClientStatus>;
  runner: ProcessRunner;
  storage: BackupStorage;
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

const LOCAL_UPLOAD_PREFIX = '/uploads/';
const SNAPSHOT_ID = /^[0-9A-F]+-[0-9A-F]+-\d+$/;
const logger = new Logger('BackupAttempt');

/**
 * Runs one Backup attempt in the spec's order (#2111). Every awaited operation
 * settles before this function returns or throws, so a caller that releases the
 * lock afterwards knows no child process or storage request is still running.
 * On failure no manifest has been published.
 */
export async function runBackupAttempt(
  deps: BackupAttemptDeps,
  attemptId: string,
  signal: AbortSignal,
  onRecoveryPoint: (recoveryPoint: string) => void,
): Promise<BackupAttemptResult> {
  const { config, runner, storage } = deps;
  // tar and age need only PATH. Neither is given the database or the S3 credentials (#2106).
  const commandEnv: NodeJS.ProcessEnv = { PATH: deps.toolEnv.PATH };
  const now = deps.now ?? (() => new Date());
  // Set once the snapshot is taken. Every storage key and the Local copy directory are derived from it.
  let recoveryPoint = '';
  let localDir = '';
  let manifestKey = '';
  let localDirCreated = false;
  /** Set just before the manifest request is sent: from then on the manifest may exist even if the attempt fails. */
  let manifestRequested = false;
  let currentStep: BackupStep = 'prepare';
  let attemptDir = '';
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
    attemptDir = await enter('prepare', 'Could not create the temporary directory', () =>
      prepareAttemptDir(config.localCopyDir, attemptId),
    );
    pgEnv = await enter('prepare', 'Could not write the database TLS files', async () => ({
      ...deps.toolEnv,
      ...(await writeLibpqTlsEnv(deps.tls, attemptDir)),
    }));

    // 1. Version check, before any dump.
    const status = await enter('version-check', 'The PostgreSQL version check could not complete', () =>
      untilAborted(deps.versionCheck(), signal),
    );
    if (status.state === 'mismatch') {
      throw new BackupStepError('version-check', 'The PostgreSQL client and server major versions do not match');
    }
    if (status.state !== 'compatible') {
      throw new BackupStepError('version-check', 'The PostgreSQL version check could not complete');
    }

    // 2 and 3. Snapshot transaction, references, and the dump inside it.
    const queryRunner = deps.dataSource.createQueryRunner();
    let references: string[] = [];
    const dumpPath = path.join(attemptDir, 'erp_db.dump');
    try {
      const snapshot = await enter('snapshot', 'Could not export a consistent database snapshot', async () => {
        // Every database call is bounded by the deadline, so none can hold the lock past it (#2106).
        await untilAborted(queryRunner.connect(), signal);
        await untilAborted(queryRunner.startTransaction('REPEATABLE READ'), signal);
        // The snapshot is taken by the first statement of the transaction, so it exists no earlier than this
        // reading. Every transaction committed before the reading is therefore in the Backup. The Recovery point
        // is this reading, not the attempt's start: it can be earlier than the snapshot, never later, so it never
        // claims data the Backup lacks. Its precision is the millisecond of the Node clock.
        const requestedAt = now();
        const rows = await untilAborted(queryRunner.query('SELECT pg_export_snapshot() AS id'), signal);
        const id = String(rows?.[0]?.id ?? '');
        if (!SNAPSHOT_ID.test(id)) throw new Error('unexpected snapshot identifier');
        return { id, requestedAt };
      });
      const snapshotId = snapshot.id;
      recoveryPoint = formatRecoveryPoint(snapshot.requestedAt);
      localDir = path.join(config.localCopyDir, recoveryPoint);
      manifestKey = manifestKeyFor(recoveryPoint);
      onRecoveryPoint(recoveryPoint);

      references = await enter('snapshot', 'Could not read the upload references', () =>
        untilAborted(readUploadReferences(queryRunner), signal),
      );

      await enter('dump', 'pg_dump failed', () =>
        runner.run(
          {
            command: 'pg_dump',
            args: ['--format=custom', `--snapshot=${snapshotId}`],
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

    // 4. Globals.
    const globalsPath = path.join(attemptDir, 'globals.sql');
    await enter('globals', 'pg_dumpall --globals-only failed', () =>
      runner.run({ command: 'pg_dumpall', args: ['--globals-only'], env: pgEnv, stdoutPath: globalsPath }, signal),
    );

    // 5. Uploads archive. A missing uploads directory is acceptable only when no
    // logo refers to it, and then the empty archive is logged rather than silent.
    const uploadsTarPath = path.join(attemptDir, 'uploads.tar');
    await enter('uploads-archive', 'Could not archive the uploads directory', async () => {
      let uploadsSource = deps.uploadsDir;
      if (!(await isDirectory(deps.uploadsDir))) {
        if (references.length > 0) {
          throw new BackupStepError('uploads-archive', 'The uploads directory is missing, but a logo refers to it');
        }
        logger.warn('The uploads directory does not exist; archiving an empty uploads set because no logo refers to it');
        uploadsSource = await makeEmptyDir(attemptDir);
      }
      await runner.run(
        { command: 'tar', args: ['-cf', '-', '-C', uploadsSource, '.'], env: commandEnv, stdoutPath: uploadsTarPath },
        signal,
      );
    });

    // 6, 7, 8. Checks.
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

    // 9. Package the three parts once, then encrypt. The plaintext is removed here.
    const tarPath = path.join(attemptDir, 'backup.tar');
    await enter('encrypt', 'Could not package the backup', () =>
      runner.run(
        {
          command: 'tar',
          args: ['-cf', '-', '-C', attemptDir, 'erp_db.dump', 'globals.sql', 'uploads.tar'],
          env: commandEnv,
          stdoutPath: tarPath,
        },
        signal,
      ),
    );
    const archivePath = path.join(attemptDir, ARCHIVE_NAME);
    await enter('encrypt', 'Encryption with age failed', async () => {
      // The encrypted output is created with mode 0600 before age writes it, whatever the process umask (spec: .tmp is 0600).
      await fsp.writeFile(archivePath, '', { mode: 0o600 });
      await fsp.chmod(archivePath, 0o600);
      await runner.run(
        { command: 'age', args: ['-r', config.ageRecipient, '-o', archivePath, tarPath], env: commandEnv },
        signal,
      );
    });
    await removeFiles(attemptDir, ['erp_db.dump', 'globals.sql', 'uploads.tar', 'backup.tar']);

    const archive = await enter('encrypt', 'Could not read the encrypted archive', () => hashFile(archivePath));

    // 10. Local copy, outside .tmp/.
    await enter('local-copy', 'Could not move the encrypted archive into the local copy', async () => {
      await fsp.mkdir(config.localCopyDir, { recursive: true, mode: 0o700 });
      // Not recursive: a Recovery point names one Backup, so an existing directory is refused, never reused.
      await fsp.mkdir(localDir, { mode: 0o700 });
      localDirCreated = true;
      await fsp.rename(archivePath, path.join(localDir, ARCHIVE_NAME));
    });
    const localArchive = path.join(localDir, ARCHIVE_NAME);

    // 11. Upload. An existing prefix is never overwritten.
    const archiveKey = archiveKeyFor(recoveryPoint);
    await enter('upload', 'Upload to storage failed', async () => {
      const existing = (await storage.head(archiveKey, signal)) ?? (await storage.head(manifestKey, signal));
      if (existing) throw new BackupStepError('upload', 'The backup prefix already exists in storage');
      await storage.put(archiveKey, fs.createReadStream(localArchive), archive.size, signal);
    });

    // 12. Read back and compare.
    await enter('read-back', 'Read-back from storage failed', async () => {
      const body = await storage.get(archiveKey, signal);
      const hash = createHash('sha256');
      let size = 0;
      for await (const chunk of body) {
        hash.update(chunk as Buffer);
        size += (chunk as Buffer).length;
      }
      if (size !== archive.size || hash.digest('hex') !== archive.sha256) {
        throw new BackupStepError('read-back', 'Read-back did not match the encrypted archive');
      }
    });

    // 13. Manifest, uploaded last.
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
    const manifestBytes = Buffer.byteLength(manifestText, 'utf8');
    await enter('manifest', 'Writing the manifest failed', async () => {
      await fsp.writeFile(path.join(localDir, MANIFEST_NAME), manifestText, { mode: 0o600 });
      manifestRequested = true;
      await storage.put(manifestKey, Readable.from([Buffer.from(manifestText, 'utf8')]), manifestBytes, signal);
    });

    // 14. The manifest must be visible in storage.
    await enter('publish', 'The manifest could not be confirmed in storage', async () => {
      const head = await storage.head(manifestKey, signal);
      if (!head || head.size !== manifestBytes) {
        throw new BackupStepError('publish', 'The manifest could not be confirmed in storage');
      }
    });

    return { recoveryPoint, manifest };
  } catch (error) {
    // An aborted or failed request can still commit on the server, so a failed
    // attempt that sent the manifest must withdraw it and confirm it is gone (#2106).
    const failure = manifestRequested ? await withdrawOrFail(storage, manifestKey, error) : error;
    if (localDirCreated) {
      // Best effort: a failed attempt keeps no local copy. If this removal fails, the
      // retention pass prunes the copy once it is 24 hours old.
      await fsp.rm(localDir, { recursive: true, force: true }).catch(() => undefined);
    }
    if (failure instanceof BackupStepError) throw failure;
    throw new BackupStepError(currentStep, 'Unexpected error during the Backup', failure);
  } finally {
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

async function prepareAttemptDir(localCopyDir: string, attemptId: string): Promise<string> {
  const tmpRoot = path.join(localCopyDir, '.tmp');
  await fsp.mkdir(tmpRoot, { recursive: true, mode: 0o700 });
  const attemptDir = path.join(tmpRoot, attemptId);
  await fsp.mkdir(attemptDir, { mode: 0o700 });
  await fsp.chmod(attemptDir, 0o700);
  return attemptDir;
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
 * Deletes a manifest whose request was sent, then confirms it is absent. A delete
 * on the versioned bucket leaves the manifest version recoverable by an operator,
 * but the listing shows nothing once the delete marker is set. Returns false when
 * absence cannot be confirmed: storage errors are never treated as absence.
 */
async function withdrawManifest(storage: BackupStorage, key: string): Promise<boolean> {
  // A fresh signal, because the attempt's own signal is already aborted (#2106).
  const signal = AbortSignal.timeout(BACKUP_WITHDRAW_RESERVE_MS);
  try {
    await storage.delete(key, signal);
    return (await storage.head(key, signal)) === null;
  } catch {
    return false;
  }
}

/** Keeps the attempt's failure, unless the manifest cannot be confirmed removed, which becomes the failure. */
async function withdrawOrFail(storage: BackupStorage, key: string, failure: unknown): Promise<unknown> {
  if (await withdrawManifest(storage, key)) return failure;
  logger.error('The manifest of a failed Backup could not be confirmed removed from storage');
  return new WithdrawalUnconfirmedError();
}

async function makeEmptyDir(parent: string): Promise<string> {
  const dir = path.join(parent, 'empty-uploads');
  await fsp.mkdir(dir, { mode: 0o700 });
  return dir;
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await fsp.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

async function hashFile(filePath: string): Promise<{ size: number; sha256: string }> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk as Buffer);
    size += (chunk as Buffer).length;
  }
  return { size, sha256: hash.digest('hex') };
}

async function removeFiles(dir: string, names: string[]): Promise<void> {
  await Promise.all(names.map((name) => fsp.rm(path.join(dir, name), { force: true })));
}

function abortFailure(step: BackupStep, signal: AbortSignal, cause?: unknown): BackupStepError {
  const reason = signal.reason instanceof Error ? signal.reason.message : 'Backup was cancelled';
  return new BackupStepError(step, reason, cause);
}
