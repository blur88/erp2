import * as fs from 'node:fs';
import * as net from 'node:net';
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
  PUBLISHING_MARKER,
} from './backup-manifest';
import {
  createStagingDir,
  fsyncPath,
  hashFile,
  storageAvailability,
  withdrawManifest,
} from './backup-storage';
import { ProcessRunner } from './backup-process-runner';
import { writeLibpqTlsEnv } from './backup-postgres-tls';
import {
  BackupStep,
  BackupStepError,
  PublicationUnknownError,
  untilAborted,
  WithdrawalUnconfirmedError,
} from './backup.types';

export interface BackupAttemptDeps {
  /** How long an operation may run past the deadline before it is reported. Reporting never releases the lock (#2106). */
  settleAlarmMs: number;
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
  /**
   * Whether the directory flush after the commit was confirmed. `unconfirmed` means the Backup is committed but the
   * storage did not confirm the flush, so a crash before the disk does may leave it unlisted (#2106).
   */
  durability: 'confirmed' | 'unconfirmed';
}

/** Read through the object: ESM named imports of built-ins are snapshots, so tests can intercept these calls. */
const fsp = fs.promises;

const LOCAL_UPLOAD_PREFIX = '/uploads/';
const SNAPSHOT_ID = /^[0-9A-F]+-[0-9A-F]+-\d+$/;
const logger = new Logger('BackupAttempt');

/**
 * Runs one Backup attempt in the spec's order (#2111). Every operation the attempt starts is awaited to settlement
 * before this function returns or throws, even after the deadline has aborted the attempt. A caller that releases the
 * Backup lock afterwards therefore knows no child process, file operation or database connection is still running
 * (#2106). A Backup becomes listed only by its commit, the removal of the publishing marker, which starts only before the
 * deadline and is never undone. Until then the directory stays unlisted, even after a crash.
 */
export async function runBackupAttempt(
  deps: BackupAttemptDeps,
  attemptId: string,
  signal: AbortSignal,
  onRecoveryPoint: (recoveryPoint: string) => void,
): Promise<BackupAttemptResult> {
  const { config, runner } = deps;
  const root = config.storageDir;
  // tar needs only PATH. It is not given the database connection settings (#2106).
  const commandEnv: NodeJS.ProcessEnv = { PATH: deps.toolEnv.PATH };
  const now = deps.now ?? (() => new Date());
  // Set once the snapshot is taken. Every path below the storage root is derived from it.
  let recoveryPoint = '';
  let recoveryDir = '';
  let recoveryDirCreated = false;
  /** Set before the publishing marker is first written: from then on a manifest may exist even if the attempt fails. */
  let manifestRequested = false;
  /** The operation started last. It is awaited again before the attempt is decided, even after an abort (#2106). */
  let inFlight: Promise<unknown> | null = null;
  /** The attempt's database connection, once it has been created. */
  let queryRunner: QueryRunner | null = null;
  /** Set once the connection has been returned to the pool. A returned connection belongs to the pool, so it is never closed here (#2106). */
  let connectionReturned = false;
  let currentStep: BackupStep = 'storage';
  let attemptDir = '';
  /** Private plaintext staging, outside Backup storage (#2106, #2111). Removed when the attempt ends. */
  let stagingDir = '';
  let pgEnv: NodeJS.ProcessEnv = {};

  /**
   * Runs one step. The step is tracked as in flight until it settles, so a step that outlives the deadline is still
   * awaited before the attempt is decided. Errors leave as BackupStepError with a fixed, safe message.
   */
  const enter = async <T>(
    step: BackupStep,
    safeMessage: string,
    work: () => Promise<T>,
  ): Promise<T> => {
    currentStep = step;
    if (signal.aborted) throw abortFailure(step, signal);
    // A synchronous throw from the step becomes a rejection here, so it is mapped to the step's safe message below.
    const operation = (async () => work())();
    inFlight = operation;
    try {
      return await untilAborted(operation, signal);
    } catch (error) {
      if (error instanceof BackupStepError) throw error;
      if (signal.aborted) throw abortFailure(step, signal, error);
      throw new BackupStepError(step, safeMessage, error);
    }
  };

  try {
    // 1. Storage must be a writable real directory. Nothing is created here: a missing root is refused, never made.
    await enter('storage', 'Backup storage is unavailable', async () => {
      if (!storageAvailability(root).available)
        throw new BackupStepError('storage', 'Backup storage is unavailable');
    });

    attemptDir = await enter(
      'prepare',
      'Could not create the temporary directory',
      () => prepareAttemptDir(root, attemptId),
    );
    stagingDir = await enter(
      'prepare',
      'Could not create the staging directory',
      () => createStagingDir(root, attemptId, deps.stagingParent),
    );
    // The TLS files are secrets, so they are staged with the plaintext, never written under Backup storage.
    pgEnv = await enter(
      'prepare',
      'Could not write the database TLS files',
      async () => ({
        ...deps.toolEnv,
        ...(await writeLibpqTlsEnv(deps.tls, stagingDir)),
      }),
    );

    // 2. Version check, before any dump.
    const status = await enter(
      'version-check',
      'The PostgreSQL version check could not complete',
      () => deps.versionCheck(),
    );
    if (status.state === 'mismatch') {
      throw new BackupStepError(
        'version-check',
        'The PostgreSQL client and server major versions do not match',
      );
    }
    if (status.state !== 'compatible') {
      throw new BackupStepError(
        'version-check',
        'The PostgreSQL version check could not complete',
      );
    }

    // 3 and 4. Snapshot transaction, references, and the dump inside it.
    const db: QueryRunner = deps.dataSource.createQueryRunner();
    queryRunner = db;
    let references: string[] = [];
    const dumpPath = path.join(stagingDir, 'erp_db.dump');
    try {
      const snapshot = await enter(
        'snapshot',
        'Could not export a consistent database snapshot',
        async () => {
          await db.connect();
          await db.startTransaction('REPEATABLE READ');
          // The snapshot is taken by the first statement of the transaction, so it exists no earlier than this
          // reading. Every transaction committed before the reading is therefore in the Backup. The Recovery point is
          // this reading, not the attempt's start: it can be earlier than the snapshot, never later, so it never claims
          // data the Backup lacks. Its precision is the millisecond of the Node clock.
          const requestedAt = now();
          const rows = await db.query('SELECT pg_export_snapshot() AS id');
          const id = String(rows?.[0]?.id ?? '');
          if (!SNAPSHOT_ID.test(id))
            throw new Error('unexpected snapshot identifier');
          return { id, requestedAt };
        },
      );
      recoveryPoint = formatRecoveryPoint(snapshot.requestedAt);
      recoveryDir = path.join(root, recoveryPoint);
      onRecoveryPoint(recoveryPoint);

      references = await enter(
        'snapshot',
        'Could not read the upload references',
        () => readUploadReferences(db),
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
        db.commitTransaction(),
      );
    } finally {
      if (signal.aborted) {
        // Asks the pool to end the connection, which unblocks a query that is still running. Whether the connection has
        // closed is confirmed later, once every operation has settled (#2106).
        requestConnectionEnd(db, signal.reason);
      } else {
        // The normal path waits for the rollback and the release too. If the deadline passes meanwhile, the connection is
        // asked to end, which lets a release that is still pending return (#2106).
        const endOnAbort = () => requestConnectionEnd(db, signal.reason);
        signal.addEventListener('abort', endOnAbort, { once: true });
        try {
          if (db.isTransactionActive) {
            await untilSettled(
              db.rollbackTransaction(),
              'A database rollback',
              signal,
              deps.settleAlarmMs,
            );
          }
          // A release that finished after the deadline asked the connection to end, so it is not a returned connection:
          // the socket is closed by closeConnection below.
          await untilSettled(
            db.release().then(() => {
              if (!signal.aborted) connectionReturned = true;
            }),
            'A database connection release',
            signal,
            deps.settleAlarmMs,
          );
        } finally {
          signal.removeEventListener('abort', endOnAbort);
        }
      }
    }

    // 5. Globals.
    const globalsPath = path.join(stagingDir, 'globals.sql');
    await enter('globals', 'pg_dumpall --globals-only failed', () =>
      runner.run(
        {
          command: 'pg_dumpall',
          args: ['--globals-only'],
          env: pgEnv,
          stdoutPath: globalsPath,
        },
        signal,
      ),
    );

    // 6. Uploads archive. A missing uploads directory is acceptable only when no logo refers to it.
    const uploadsTarPath = path.join(stagingDir, 'uploads.tar');
    await enter(
      'uploads-archive',
      'Could not archive the uploads directory',
      async () => {
        let uploadsSource = deps.uploadsDir;
        if (!(await isDirectory(deps.uploadsDir))) {
          if (references.length > 0) {
            throw new BackupStepError(
              'uploads-archive',
              'The uploads directory is missing, but a logo refers to it',
            );
          }
          logger.warn(
            'The uploads directory does not exist; archiving an empty uploads set because no logo refers to it',
          );
          uploadsSource = await makeEmptyDir(stagingDir);
        }
        await runner.run(
          {
            command: 'tar',
            args: ['-cf', '-', '-C', uploadsSource, '.'],
            env: commandEnv,
            stdoutPath: uploadsTarPath,
          },
          signal,
        );
      },
    );

    // 7, 8, 9. Checks.
    await enter(
      'checks',
      'A referenced upload is missing from the uploads archive',
      async () => {
        const listing = await runner.run(
          {
            command: 'tar',
            args: ['-tf', uploadsTarPath],
            env: commandEnv,
            captureStdout: true,
          },
          signal,
        );
        const entries = new Set(
          listing.stdout
            .split('\n')
            .map(normaliseTarEntry)
            .filter((entry) => entry.length > 0),
        );
        const missing = references.filter((entry) => !entries.has(entry));
        if (missing.length > 0)
          throw new Error('reference missing from archive');
      },
    );

    await enter(
      'checks',
      'The database dump could not be read by pg_restore',
      () =>
        runner.run(
          {
            command: 'pg_restore',
            args: ['--exit-on-error', '--file=/dev/null', dumpPath],
            env: pgEnv,
          },
          signal,
        ),
    );

    await enter(
      'checks',
      'The application role is missing from the globals',
      async () => {
        const globals = await fsp.readFile(globalsPath, 'utf8');
        if (!hasRoleStatement(globals, deps.appRole))
          throw new Error('role missing from globals');
      },
    );

    // 10. Package the three parts into one unencrypted archive.
    const archivePath = path.join(attemptDir, ARCHIVE_NAME);
    await enter('archive', 'Could not package the backup', () =>
      runner.run(
        {
          command: 'tar',
          args: [
            '-cf',
            '-',
            '-C',
            stagingDir,
            'erp_db.dump',
            'globals.sql',
            'uploads.tar',
          ],
          env: commandEnv,
          stdoutPath: archivePath,
        },
        signal,
      ),
    );
    await enter('archive', 'Could not remove the plaintext parts', () =>
      removeFiles(stagingDir, ['erp_db.dump', 'globals.sql', 'uploads.tar']),
    );

    // Recorded here; the store step must reproduce exactly these values from the final location.
    const archive = await enter('archive', 'Could not read the archive', () =>
      hashFile(archivePath),
    );

    // 11. Move the archive into the Backup's own directory. An existing directory is refused, never reused.
    const storedArchive = path.join(recoveryDir, ARCHIVE_NAME);
    await enter('store', 'Could not store the archive', async () => {
      await fsp.mkdir(recoveryDir, { mode: 0o700 });
      recoveryDirCreated = true;
      await fsp.chmod(recoveryDir, 0o700);
    });
    await enter('store', 'Could not store the archive', async () => {
      await fsp.rename(archivePath, storedArchive);
      await fsyncPath(storedArchive);
      await fsyncPath(recoveryDir);
    });

    // 12. Read the archive again from its final location and compare it with the values recorded above.
    await enter('store', 'Could not store the archive', async () => {
      const stored = await hashFile(storedArchive);
      if (stored.size !== archive.size || stored.sha256 !== archive.sha256) {
        throw new BackupStepError(
          'store',
          'The stored archive did not match the archive',
        );
      }
    });

    // 13. Manifest: written under a temporary name, then renamed into place. The rename makes the manifest exist.
    const manifest = buildManifest({
      recoveryPoint,
      release: deps.release,
      serverMajor: status.serverMajor,
      clientMajor: status.clientMajor,
      archiveSize: archive.size,
      archiveSha256: archive.sha256,
    });
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    const manifestPath = path.join(recoveryDir, MANIFEST_NAME);
    const tempPath = path.join(recoveryDir, MANIFEST_TEMP_NAME);
    const markerPath = path.join(recoveryDir, PUBLISHING_MARKER);
    await enter('manifest', 'Writing the manifest failed', async () => {
      // Set before the first write, so a withdrawal covers whatever that write leaves behind (#2106).
      manifestRequested = true;
      // The marker is written, and its directory entry flushed, before any manifest byte. Until the commit removes the
      // marker the directory is never listed, even after a crash (#2106).
      await writeFileDurable(markerPath, '');
      await fsyncPath(recoveryDir);
    });
    await enter('manifest', 'Writing the manifest failed', () =>
      writeFileDurable(tempPath, manifestText),
    );
    await enter('manifest', 'Writing the manifest failed', async () => {
      await fsp.rename(tempPath, manifestPath);
      await fsyncPath(recoveryDir);
    });

    // 14. The published manifest must read back and parse, and name this Backup. Every check ends here. The commit below
    // is the only point at which the Backup can become listed, so nothing before it may leave a Backup behind (#2106).
    await enter(
      'publish',
      'The manifest could not be confirmed in storage',
      async () => {
        const text = await fsp.readFile(manifestPath, 'utf8');
        if (parseManifest(text, recoveryPoint).manifest === null) {
          throw new BackupStepError(
            'publish',
            'The manifest could not be confirmed in storage',
          );
        }
      },
    );

    // 15. Commit: the publishing marker is removed. It starts only before the deadline. Once started, it is awaited to
    // settlement and is never raced against the abort, so a commit that completes is a Backup however late it completes.
    if (signal.aborted) throw abortFailure('publish', signal);
    const outcome = await commitPublication(
      markerPath,
      signal,
      deps.settleAlarmMs,
    );
    if (outcome === 'unknown') throw new PublicationUnknownError();
    if (outcome === 'not-committed')
      throw new BackupStepError(
        'publish',
        'The publishing marker could not be removed',
      );

    // 16. Committed. The directory is flushed so the commit survives a crash. A failed flush is reported as unconfirmed:
    // it is never rolled back, and the marker is never recreated (#2106).
    const flush = fsyncPath(recoveryDir).then(
      () => true,
      () => false,
    );
    await untilSettled(
      flush,
      'The directory flush after a Backup commit',
      signal,
      deps.settleAlarmMs,
    );
    return {
      recoveryPoint,
      manifest,
      durability: (await flush) ? 'confirmed' : 'unconfirmed',
    };
  } catch (error) {
    // Nothing is decided while an operation is still running. Each one is awaited however long it takes; the deadline
    // only reports it. The lock is released only after this returns (#2106).
    if (inFlight)
      await untilSettled(
        inFlight,
        'A Backup file operation',
        signal,
        deps.settleAlarmMs,
      );
    // A cancelled attempt's database connection is confirmed closed, not assumed closed, before anything is withdrawn.
    // A connection already returned to the pool is left alone.
    if (signal.aborted && queryRunner && !connectionReturned) {
      await untilSettled(
        closeConnection(queryRunner),
        'A database connection',
        signal,
        deps.settleAlarmMs,
      );
    }
    // An unknown publication is neither withdrawn nor assumed failed. Its state is read from storage at restart (#2106).
    if (error instanceof PublicationUnknownError) throw error;
    // A failed attempt that reached the manifest withdraws it and confirms it is gone. The marker is never removed by a
    // failure, so a manifest the withdrawal leaves behind stays unlisted (#2106). The directory is removed only when
    // the withdrawal is confirmed.
    let withdrawn = true;
    if (manifestRequested) {
      withdrawn = await withdrawManifest(recoveryDir);
    }
    if (recoveryDirCreated && withdrawn)
      await fsp
        .rm(recoveryDir, { recursive: true, force: true })
        .catch(() => undefined);
    if (!withdrawn)
      logger.error(
        'The manifest of a failed Backup could not be confirmed removed',
      );
    const failure = withdrawn ? error : new WithdrawalUnconfirmedError();
    if (failure instanceof BackupStepError) throw failure;
    throw new BackupStepError(
      currentStep,
      'Unexpected error during the Backup',
      failure,
    );
  } finally {
    if (stagingDir)
      await fsp
        .rm(stagingDir, { recursive: true, force: true })
        .catch(() => undefined);
    if (attemptDir)
      await fsp
        .rm(attemptDir, { recursive: true, force: true })
        .catch(() => undefined);
  }
}

/**
 * Waits until an operation has settled, however long that takes. The alarm after `alarmAfterAbortMs` only reports: an
 * overdue operation has not stopped, so the Backup lock stays held until it settles or the process restarts (#2106).
 */
export async function untilSettled(
  work: Promise<unknown>,
  what: string,
  signal: AbortSignal,
  alarmAfterAbortMs: number,
): Promise<void> {
  // The alarm is armed by the deadline, not by the start of the wait, so it never reports before the deadline has passed.
  let alarm: NodeJS.Timeout | undefined;
  const arm = () => {
    alarm = setTimeout(
      () =>
        logger.error(
          `${what} has not settled after the Backup deadline. Backups are held until it does.`,
        ),
      alarmAfterAbortMs,
    );
  };
  if (signal.aborted) arm();
  else signal.addEventListener('abort', arm, { once: true });
  try {
    await work.catch(() => undefined);
  } finally {
    clearTimeout(alarm);
    signal.removeEventListener('abort', arm);
  }
}

/** The outcome of the commit. `unknown` means the marker's state could not be read after its removal was rejected. */
type CommitOutcome = 'committed' | 'not-committed' | 'unknown';

/**
 * Removes the publishing marker, the single commit point of a Backup (#2106). The removal is awaited to settlement and
 * its rejection is settled by the marker's state: absent means committed, present means not committed, and a marker
 * that cannot be read means unknown. Nothing else decides the outcome.
 */
async function commitPublication(
  markerPath: string,
  signal: AbortSignal,
  alarmAfterAbortMs: number,
): Promise<CommitOutcome> {
  const removal = fsp.rm(markerPath).then(
    () => null,
    (error: unknown) => ({ error }),
  );
  await untilSettled(
    removal,
    'The publishing marker removal',
    signal,
    alarmAfterAbortMs,
  );
  if ((await removal) === null) return 'committed';
  try {
    await fsp.lstat(markerPath);
    return 'not-committed';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? 'committed'
      : 'unknown';
  }
}

/**
 * Asks the pool to end the attempt's connection. That unblocks a query still running, but TypeORM resolves before the
 * socket has closed, so it proves nothing about the socket (#2106). A runner without the method falls back to release.
 */
function requestConnectionEnd(queryRunner: QueryRunner, reason: unknown): void {
  const runner = queryRunner as unknown as {
    releasePostgresConnection?: (error: unknown) => Promise<void>;
  };
  const ended = runner.releasePostgresConnection
    ? runner.releasePostgresConnection(reason)
    : queryRunner.release();
  ended.catch(() => undefined);
}

/**
 * Confirms the attempt's database connection has closed: its socket is destroyed and its close awaited. A connection
 * that never opened has nothing to close. Needs the pg client that TypeORM keeps on `databaseConnection` (verified
 * against the installed typeorm version).
 */
async function closeConnection(queryRunner: QueryRunner): Promise<void> {
  const client = (
    queryRunner as unknown as {
      databaseConnection?: { connection?: { stream?: unknown } };
    }
  ).databaseConnection;
  const socket = client?.connection?.stream;
  if (!(socket instanceof net.Socket) || socket.closed) return;
  const closed = new Promise<void>((resolve) =>
    socket.once('close', () => resolve()),
  );
  socket.destroy();
  await closed;
}

/**
 * Upload references from the snapshot: every company and print logo that is a
 * local /uploads/ path, including soft-deleted rows, as archive entries.
 */
export async function readUploadReferences(
  queryRunner: QueryRunner,
): Promise<string[]> {
  const companies = await queryRunner.manager.find(CompanySettings, {
    withDeleted: true,
  });
  const prints = await queryRunner.manager.find(PrintSettings, {
    withDeleted: true,
  });
  const entries = new Set<string>();
  for (const row of [...companies, ...prints] as Array<{
    logoUrl?: string | null;
  }>) {
    const entry = referenceToEntry(row.logoUrl ?? '');
    if (entry) entries.add(entry);
  }
  return [...entries];
}

/** `/uploads/logos/a.png` -> `logos/a.png`. Null for empty or external values. */
export function referenceToEntry(logoUrl: string): string | null {
  if (!logoUrl || !logoUrl.startsWith(LOCAL_UPLOAD_PREFIX)) return null;
  const segments = logoUrl.slice(LOCAL_UPLOAD_PREFIX.length).split('/');
  if (
    segments.some(
      (segment) => segment === '' || segment === '.' || segment === '..',
    )
  ) {
    throw new BackupStepError(
      'snapshot',
      'An upload reference is not a valid path',
    );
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
  const name = /^[a-z_][a-z0-9_]*$/.test(role)
    ? role
    : `"${role.replace(/"/g, '""')}"`;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^CREATE ROLE ${escaped};$`, 'm').test(globals);
}

/**
 * Creates `<root>/.tmp/<attemptId>` (0700). `.tmp` must be a real directory when it exists: a symlink is refused,
 * so work can never be written outside Backup storage.
 */
async function prepareAttemptDir(
  root: string,
  attemptId: string,
): Promise<string> {
  const tmpRoot = path.join(root, '.tmp');
  const existing = await fsp
    .lstat(tmpRoot)
    .catch((error: NodeJS.ErrnoException) => {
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
  await Promise.all(
    names.map((name) => fsp.rm(path.join(dir, name), { force: true })),
  );
}

function abortFailure(
  step: BackupStep,
  signal: AbortSignal,
  cause?: unknown,
): BackupStepError {
  const reason =
    signal.reason instanceof Error
      ? signal.reason.message
      : 'Backup was cancelled';
  return new BackupStepError(step, reason, cause);
}
