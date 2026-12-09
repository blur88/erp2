import { jest } from '@jest/globals';
import {
  ConflictException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { Client } from 'pg';
import { DataSource } from 'typeorm';
import {
  DB_PASSWORD,
  fakeDataSource,
  Harness,
  makeHarness,
  makeReadyHarness,
  seedBackup,
  waitFor,
  waitForIdle,
} from './backup-test-fixtures';
import {
  ARCHIVE_NAME,
  MANIFEST_NAME,
  MANIFEST_TEMP_NAME,
  PUBLISHING_MARKER,
} from './backup-manifest';
import { BACKUP_TIMEOUT_MS, BackupTimeoutError } from './backup.types';
import { AuditLogService } from '../audit-logs/services/audit-log.service';
import { BackupService } from './backup.service';
import { loadRecoveryHold } from './backup.config';
import { ProcessFailedError } from './backup-process-runner';

const actor = { kind: 'manual' as const, userId: 'admin-1', username: 'admin' };
const eio = () =>
  Object.assign(new Error('input/output error'), { code: 'EIO' });
const NOW_AT = new Date('2026-11-28T10:15:00.123Z');
const RP_AT = '20261128T101500123Z';

/** Recovery-point directories in Backup storage, excluding `.tmp`. */
const backupDirs = (storageDir: string): string[] =>
  fs.readdirSync(storageDir).filter((name) => !name.startsWith('.'));

/** Every manifest.json that exists under the storage root, including in-flight names. */
const manifestsIn = (storageDir: string): string[] =>
  backupDirs(storageDir).filter((name) =>
    fs.existsSync(path.join(storageDir, name, MANIFEST_NAME)),
  );

/**
 * A database runner whose query runs until its connection is ended, as a real connection behaves: ending it rejects
 * the query. `onEnd` sees the reason. `extra` adds fields such as the pg client a real connection keeps (#2106).
 */
function hangingDataSource(
  onEnd: (reason: unknown) => void = () => undefined,
  extra: Record<string, unknown> = {},
): any {
  let endQuery: (reason: unknown) => void = () => undefined;
  const queryRunner = {
    isTransactionActive: false,
    connect: async () => undefined,
    startTransaction: async () => undefined,
    query: () =>
      new Promise((_resolve, reject) => {
        endQuery = reject;
      }),
    commitTransaction: async () => undefined,
    rollbackTransaction: async () => undefined,
    release: async () => undefined,
    releasePostgresConnection: async (reason: unknown) => {
      onEnd(reason);
      endQuery(reason);
    },
    manager: { find: async () => [] },
    ...extra,
  };
  return { createQueryRunner: () => queryRunner };
}

describe('BackupService (#2111)', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await makeReadyHarness();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('start and lock', () => {
    it('rejects an overlapping start with 409 and does not audit the rejected request', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      h.postgresClient.check.mockImplementation(async () => {
        await gate;
        return { state: 'compatible', clientMajor: 19, serverMajor: 19 };
      });
      await h.service.start(actor);
      await expect(h.service.start(actor)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(h.auditLog.log).toHaveBeenCalledTimes(1);
      expect(h.auditLog.log).toHaveBeenCalledWith(
        'BACKUP_INITIATED',
        'Backup',
        expect.any(String),
        expect.objectContaining({ userId: 'admin-1' }),
      );
      release();
      await waitForIdle(h.service);
    });

    it('writes the accepted start to the audit log with the attempt identifier in metadata, not in the uuid entityId', async () => {
      const UUID =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const saved: any[] = [];
      const repository = {
        create: (dto: object) => ({ ...dto }),
        save: async (row: any) => {
          // Mirrors the production column: entityId is uuid.
          if (row.entityId !== undefined && !UUID.test(row.entityId)) {
            throw new Error(
              `invalid input syntax for type uuid: "${row.entityId}"`,
            );
          }
          saved.push(row);
          return row;
        },
      };
      const realAudit = new AuditLogService(repository as any);
      const service = new BackupService(
        h.options,
        h.service['dataSource'],
        h.postgresClient as any,
        realAudit,
        h.settings as any,
      );
      await service.prepareStartup();
      const accepted = await service.start(actor);
      await waitForIdle(service);

      expect(saved).toHaveLength(1);
      expect(saved[0]).toMatchObject({
        action: 'BACKUP_INITIATED',
        entityType: 'Backup',
        userId: 'admin-1',
        metadata: { attemptId: accepted.attemptId, trigger: 'manual' },
      });
      expect(saved[0].entityId).toBeUndefined();
    });

    it('does not let an audit failure block an accepted Backup', async () => {
      h.auditLog.log.mockRejectedValueOnce(
        new Error('audit table unavailable'),
      );
      await expect(h.service.start(actor)).resolves.toMatchObject({
        attemptId: expect.any(String),
      });
      await waitForIdle(h.service);
      expect(h.service.getStatus().lastAttempt?.result).toBe('succeeded');
    });

    it('refuses a manual start when Backup storage is missing, and writes nothing (#2111)', async () => {
      fs.rmSync(h.storageDir, { recursive: true, force: true });
      await expect(h.service.start(actor)).rejects.toThrow(
        'Backup storage is unavailable',
      );
      expect(fs.existsSync(h.storageDir)).toBe(false);
      expect(h.runner.calls).toEqual([]);
      expect(h.auditLog.log).not.toHaveBeenCalled();
    });

    it('refuses a manual start when the storage path is a symlink, so nothing is redirected (#2111)', async () => {
      const elsewhere = path.join(h.root, 'elsewhere');
      fs.mkdirSync(elsewhere);
      fs.rmSync(h.storageDir, { recursive: true, force: true });
      fs.symlinkSync(elsewhere, h.storageDir);
      await expect(h.service.start(actor)).rejects.toThrow(
        'Backup storage is unavailable',
      );
      expect(fs.readdirSync(elsewhere)).toEqual([]);
    });

    it('refuses a manual start in a recovery environment, names the flag, and starts nothing (#2113)', async () => {
      h = await makeReadyHarness({
        recovery: loadRecoveryHold({ BACKUP_RECOVERY_ENVIRONMENT: 'true' }),
      });
      const attempt = h.service.start(actor);
      await expect(attempt).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(attempt).rejects.toThrow(
        'BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION',
      );
      expect(h.runner.calls).toEqual([]);
      expect(backupDirs(h.storageDir)).toEqual([]);
      expect(h.auditLog.log).not.toHaveBeenCalled();
      expect(h.service.getStatus()).toMatchObject({
        running: null,
        lastAttempt: null,
        recoveryHold: { held: true },
      });
    });

    it('refuses a manual start when the recovery marker was never set, and names the marker (#2106)', async () => {
      h = await makeReadyHarness({ recovery: loadRecoveryHold({}) });
      const attempt = h.service.start(actor);
      await expect(attempt).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(attempt).rejects.toThrow('BACKUP_RECOVERY_ENVIRONMENT');
      expect(h.runner.calls).toEqual([]);
    });

    it('starts a manual Backup once the operator sets the allow flag', async () => {
      h = await makeReadyHarness({
        recovery: loadRecoveryHold({
          BACKUP_RECOVERY_ENVIRONMENT: 'true',
          BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION: 'true',
        }),
      });
      await h.service.start(actor);
      await waitForIdle(h.service);
      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'succeeded',
      });
    });
  });

  describe('a successful Backup', () => {
    it('publishes exactly two files in a new Recovery point directory, the manifest last, and lists it', async () => {
      const renames: string[] = [];
      const realRename = fs.promises.rename;
      jest
        .spyOn(fs.promises, 'rename')
        .mockImplementation(async (from: any, to: any) => {
          renames.push(path.basename(String(to)));
          return realRename(from, to);
        });

      await h.service.start(actor);
      await waitForIdle(h.service);

      const attempt = h.service.getStatus().lastAttempt!;
      expect(attempt).toMatchObject({ result: 'succeeded', failedStep: null });
      const dirs = backupDirs(h.storageDir);
      expect(dirs).toEqual([attempt.recoveryPoint]);
      const dir = path.join(h.storageDir, attempt.recoveryPoint!);
      expect(fs.readdirSync(dir).sort()).toEqual([ARCHIVE_NAME, MANIFEST_NAME]);
      expect(renames[renames.length - 1]).toBe(MANIFEST_NAME);

      const manifest = JSON.parse(
        fs.readFileSync(path.join(dir, MANIFEST_NAME), 'utf8'),
      );
      expect(Object.keys(manifest).sort()).toEqual(
        [
          'archive',
          'checks',
          'format_version',
          'postgres',
          'recovery_point',
          'release',
        ].sort(),
      );
      expect(manifest).toMatchObject({
        format_version: 2,
        release: '1.2.3',
        postgres: { server_major: 19, client_major: 19 },
        checks: { dump_readable: 'passed' },
      });
      expect(manifest.archive.size).toBe(
        fs.statSync(path.join(dir, ARCHIVE_NAME)).size,
      );
      const manifestText = fs.readFileSync(
        path.join(dir, MANIFEST_NAME),
        'utf8',
      );
      expect(manifestText).not.toContain(DB_PASSWORD);

      const listing = await h.service.listBackups();
      expect(listing).toMatchObject({ state: 'ok', malformed: [] });
      expect(listing.state === 'ok' && listing.backups).toHaveLength(1);
    });

    it('lists v1 as unsupported, excludes it from RPO and preserves it across startup and retention (#2143)', async () => {
      const rp = '20200101T000000000Z';
      seedBackup(h.storageDir, rp);
      const dir = path.join(h.storageDir, rp);
      const manifestPath = path.join(dir, MANIFEST_NAME);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      manifest.format_version = 1;
      manifest.archive.name = 'backup.tar.age';
      manifest.age_recipient_fingerprint = 'a'.repeat(64);
      manifest.checks.decryption = 'not verified';
      fs.renameSync(
        path.join(dir, ARCHIVE_NAME),
        path.join(dir, 'backup.tar.age'),
      );
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      const original = fs.readFileSync(manifestPath, 'utf8');
      await h.service.prepareStartup();
      expect(await h.service.listBackups()).toMatchObject({
        state: 'ok',
        backups: [],
        rpo: { state: 'none' },
        malformed: [{ reason: 'unsupported manifest format version' }],
      });
      expect(await h.service.hasCompleteBackupSince(new Date(0))).toBe(false);
      await h.service.start(actor);
      await waitForIdle(h.service);
      expect(h.service.getStatus().lastRetention?.result).toBe('succeeded');
      expect(fs.readFileSync(manifestPath, 'utf8')).toBe(original);
      expect(fs.existsSync(path.join(dir, 'backup.tar.age'))).toBe(true);
    });

    it('writes the directory as 0700 and the archive and manifest as 0600 (#2106)', async () => {
      await h.service.start(actor);
      await waitForIdle(h.service);
      const dir = path.join(
        h.storageDir,
        h.service.getStatus().lastAttempt!.recoveryPoint!,
      );
      expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(dir, ARCHIVE_NAME)).mode & 0o777).toBe(
        0o600,
      );
      expect(fs.statSync(path.join(dir, MANIFEST_NAME)).mode & 0o777).toBe(
        0o600,
      );
    });

    it('checks the version once per attempt, through the shared PostgreSQL client check', async () => {
      await h.service.start(actor);
      await waitForIdle(h.service);
      expect(h.postgresClient.check).toHaveBeenCalledTimes(1);
    });

    it('records an unreleased Backup and keeps it', async () => {
      h = await makeReadyHarness({
        release: {
          version: 'unreleased',
          status: 'development',
          configurationError: null,
        },
      });
      await h.service.start(actor);
      await waitForIdle(h.service);
      expect(h.service.getStatus().lastAttempt?.result).toBe('succeeded');
      const listing = await h.service.listBackups();
      expect(listing.state === 'ok' && listing.backups[0].release).toBe(
        'unreleased',
      );
    });

    it('logs the step that failed and the error name, and no path or secret (#2111)', async () => {
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      h.runner.fail('pg_dump', 1);
      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('failed at dump (ProcessFailedError)'),
      );
      expect(JSON.stringify(warn.mock.calls)).not.toContain(h.storageDir);
    });

    it('never overwrites an existing Recovery point directory', async () => {
      h = await makeReadyHarness({ now: () => NOW_AT });
      const existing = path.join(h.storageDir, RP_AT);
      fs.mkdirSync(existing, { mode: 0o700 });
      fs.writeFileSync(path.join(existing, 'keep.txt'), 'someone else');

      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'store',
      });
      expect(fs.readFileSync(path.join(existing, 'keep.txt'), 'utf8')).toBe(
        'someone else',
      );
      expect(fs.readdirSync(existing)).toEqual(['keep.txt']);
    });
  });

  describe('child process environment (#2106)', () => {
    it('gives every child process an explicit environment that holds no deployment secrets', async () => {
      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(h.runner.calls.length).toBeGreaterThan(0);
      for (const call of h.runner.calls) {
        // An undefined env would make the child inherit the backend's environment.
        expect(call.env).toBeDefined();
        expect(Object.keys(call.env)).not.toContain('BACKUP_STORAGE_DIR');
      }
    });
  });

  describe('uploads directory (#2106, #2111)', () => {
    it('archives an empty uploads set, with a logged warning, when the directory is missing and no logo refers to it', async () => {
      h = await makeReadyHarness({
        dataSource: fakeDataSource([{ logoUrl: null }], [{ logoUrl: null }]),
      });
      fs.rmSync(h.uploadsDir, { recursive: true, force: true });
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);

      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'succeeded',
      });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('uploads directory does not exist'),
      );
    });
  });

  describe('failures publish nothing', () => {
    const failures: Array<{
      name: string;
      step: string;
      arrange: (h: Harness) => void;
    }> = [
      {
        name: 'a version mismatch',
        step: 'version-check',
        arrange: (x) => {
          x.postgresClient.check.mockResolvedValue({
            state: 'mismatch',
            clientMajor: 18,
            serverMajor: 19,
          } as never);
        },
      },
      {
        name: 'a pg_dump failure',
        step: 'dump',
        arrange: (x) => x.runner.fail('pg_dump', 1),
      },
      {
        name: 'a missing upload reference',
        step: 'checks',
        arrange: (x) => {
          x.runner.listing = 'logos/\n';
        },
      },
      {
        name: 'a pg_restore read failure',
        step: 'checks',
        arrange: (x) => x.runner.fail('pg_restore', 1),
      },
      {
        name: 'an application role missing from the globals',
        step: 'checks',
        arrange: (x) => {
          x.runner.on('pg_dumpall', (spec) => {
            fs.writeFileSync(spec.stdoutPath!, 'CREATE ROLE someone_else;\n', {
              mode: 0o600,
            });
            return { stdout: '' };
          });
        },
      },
      {
        name: 'a packaging failure',
        step: 'archive',
        arrange: (x) => x.runner.fail('tar-package', 1),
      },
      {
        name: 'a pg_dumpall failure',
        step: 'globals',
        arrange: (x) => x.runner.fail('pg_dumpall', 1),
      },
      {
        name: 'a failed uploads archive',
        step: 'uploads-archive',
        arrange: (x) => x.runner.fail('tar-uploads', 2),
      },
      {
        name: 'a missing uploads directory that a logo refers to',
        step: 'uploads-archive',
        arrange: (x) =>
          fs.rmSync(x.uploadsDir, { recursive: true, force: true }),
      },
      {
        name: 'an archive that changes between packaging and storage',
        step: 'store',
        arrange: () => {
          const realRename = fs.promises.rename;
          jest
            .spyOn(fs.promises, 'rename')
            .mockImplementation(async (from: any, to: any) => {
              if (String(to).endsWith(ARCHIVE_NAME))
                fs.appendFileSync(String(from), 'tampered');
              return realRename(from, to);
            });
        },
      },
      {
        name: 'a manifest that disappears before it is confirmed',
        step: 'publish',
        arrange: () => {
          const realRename = fs.promises.rename;
          jest
            .spyOn(fs.promises, 'rename')
            .mockImplementation(async (from: any, to: any) => {
              await realRename(from, to);
              if (String(to).endsWith(MANIFEST_NAME)) fs.rmSync(String(to));
            });
        },
      },
      {
        name: 'an interrupted publish of the manifest',
        step: 'manifest',
        arrange: () => {
          const realRename = fs.promises.rename;
          jest
            .spyOn(fs.promises, 'rename')
            .mockImplementation(async (from: any, to: any) => {
              if (String(to).endsWith(MANIFEST_NAME))
                throw new Error('disk interrupted');
              return realRename(from, to);
            });
        },
      },
    ];

    it('keeps the existing valid Backups, newest first, when an attempt fails (#2111)', async () => {
      seedBackup(h.storageDir, '20261126T180000000Z');
      seedBackup(h.storageDir, '20261127T180000000Z');
      h.runner.fail('pg_dump', 1);
      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'dump',
      });
      expect(manifestsIn(h.storageDir).sort()).toEqual([
        '20261126T180000000Z',
        '20261127T180000000Z',
      ]);
      const listing = await h.service.listBackups();
      expect(listing).toMatchObject({
        state: 'ok',
        backups: [
          expect.objectContaining({ recoveryPoint: '20261127T180000000Z' }),
          expect.objectContaining({ recoveryPoint: '20261126T180000000Z' }),
        ],
      });
    });

    it.each(failures)(
      '$name fails at $step, publishes no manifest, and lists nothing',
      async ({ step, arrange }) => {
        arrange(h);
        await h.service.start(actor);
        await waitForIdle(h.service);

        const attempt = h.service.getStatus().lastAttempt;
        expect(attempt).toMatchObject({ result: 'failed', failedStep: step });
        expect(manifestsIn(h.storageDir)).toEqual([]);
        expect(backupDirs(h.storageDir)).toEqual([]);

        const listing = await h.service.listBackups();
        expect(listing).toMatchObject({
          state: 'ok',
          backups: [],
          malformed: [],
        });
      },
    );

    describe('storage disappears during an attempt (#2111)', () => {
      // Storage is moved away, as a dropped mount would leave it, at two points: while tar writes the archive, and at
      // the final move into the Backup's directory, where the archive is read from its final location.
      const moments: Array<{
        name: string;
        step: string;
        arrange: (x: Harness, away: string) => void;
      }> = [
        {
          name: 'during packaging',
          step: 'archive',
          arrange: (x, away) => {
            x.runner.on('tar-package', () => {
              fs.renameSync(x.storageDir, away);
              throw new ProcessFailedError(
                'tar-package',
                1,
                'scripted failure',
              );
            });
          },
        },
        {
          name: 'at the final move into the Backup directory',
          step: 'store',
          arrange: (x, away) => {
            const realRename = fs.promises.rename;
            jest
              .spyOn(fs.promises, 'rename')
              .mockImplementation(async (from: any, to: any) => {
                if (String(to).endsWith(ARCHIVE_NAME))
                  fs.renameSync(x.storageDir, away);
                return realRename(from, to);
              });
          },
        },
      ];

      it.each(moments)(
        'fails $name, publishes nothing, and deletes no existing Backup',
        async ({ step, arrange }) => {
          const away = path.join(h.root, 'storage-away');
          seedBackup(h.storageDir, '20261126T180000000Z');
          arrange(h, away);

          await h.service.start(actor);
          await waitForIdle(h.service);

          expect(h.service.getStatus().lastAttempt).toMatchObject({
            result: 'failed',
            failedStep: step,
          });
          expect(h.service.getStatus().running).toBeNull();
          // The attempt does not recreate the storage directory, so nothing is written to a path that is no longer storage.
          expect(fs.existsSync(h.storageDir)).toBe(false);
          expect(await h.service.listBackups()).toMatchObject({
            state: 'unavailable',
            reason: expect.stringContaining('missing'),
          });
          // While storage was away, no completed Backup was published, and the held Backup was not deleted.
          expect(manifestsIn(away)).toEqual(['20261126T180000000Z']);

          fs.renameSync(away, h.storageDir);
          expect(manifestsIn(h.storageDir)).toEqual(['20261126T180000000Z']);
          expect(await h.service.listBackups()).toMatchObject({
            state: 'ok',
            backups: [
              expect.objectContaining({ recoveryPoint: '20261126T180000000Z' }),
            ],
          });
        },
      );
    });

    it('a snapshot that cannot be exported fails at snapshot before any dump runs', async () => {
      const dataSource = {
        createQueryRunner: () => ({
          isTransactionActive: false,
          connect: async () => undefined,
          startTransaction: async () => undefined,
          query: async () => [],
          commitTransaction: async () => undefined,
          rollbackTransaction: async () => undefined,
          release: async () => undefined,
          manager: { find: async () => [] },
        }),
      };
      h = await makeReadyHarness({ dataSource });
      await h.service.start(actor);
      await waitForIdle(h.service);
      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'snapshot',
      });
      expect(h.runner.calls.some((call) => call.command === 'pg_dump')).toBe(
        false,
      );
      expect(backupDirs(h.storageDir)).toEqual([]);
    });

    it('reports the failing step and a fixed, sanitised error without secrets or paths', async () => {
      h.runner.fail('pg_dump', 1);
      await h.service.start(actor);
      await waitForIdle(h.service);
      const status = h.service.getStatus();
      expect(status.lastAttempt?.error).toBe('pg_dump failed');
      expect(JSON.stringify(status)).not.toContain(DB_PASSWORD);
      expect(JSON.stringify(status)).not.toContain(h.storageDir);
    });
  });

  describe('timeout and cancellation ordering', () => {
    it('kills the child and only releases the lock after it has closed', async () => {
      h = await makeReadyHarness({ timeoutMs: 400 });
      let closed = false;
      let lockHeldWhileKilling = false;
      h.runner.on('pg_dump', (_spec, signal) => {
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            // Simulate a slow kill: the child only closes after 30ms.
            setTimeout(() => {
              lockHeldWhileKilling = h.service.getStatus().running !== null;
              closed = true;
              reject(signal.reason);
            }, 30);
          });
        });
      });

      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(closed).toBe(true);
      expect(lockHeldWhileKilling).toBe(true);
      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'dump',
      });
      expect(h.service.getStatus().running).toBeNull();
    });

    it('keeps the existing valid Backups when a timeout kills the dump, and publishes nothing (#2106)', async () => {
      h = await makeReadyHarness({ timeoutMs: 400 });
      seedBackup(h.storageDir, '20261126T180000000Z');
      h.runner.on('pg_dump', (_spec, signal) => {
        return new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
        });
      });

      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'dump',
      });
      expect(h.service.getStatus().running).toBeNull();
      expect(manifestsIn(h.storageDir)).toEqual(['20261126T180000000Z']);
      expect(await h.service.listBackups()).toMatchObject({
        state: 'ok',
        backups: [
          expect.objectContaining({ recoveryPoint: '20261126T180000000Z' }),
        ],
      });
    });

    it('holds the lock while an archive move outlives the deadline, then publishes nothing (#2106)', async () => {
      h = await makeReadyHarness({ timeoutMs: 400 });
      const realRename = fs.promises.rename;
      let finishMove: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        finishMove = resolve;
      });
      jest
        .spyOn(fs.promises, 'rename')
        .mockImplementation(async (from: any, to: any) => {
          if (String(to).endsWith(ARCHIVE_NAME)) await held;
          return realRename(from, to);
        });
      await h.service.start(actor);
      await new Promise((resolve) => setTimeout(resolve, 600));

      // Past the deadline the move has not settled, so the lock is still held and nothing else can start.
      expect(h.service.getStatus().running).not.toBeNull();
      expect(h.service.getStatus().lastAttempt).toBeNull();
      await expect(h.service.start(actor)).rejects.toBeInstanceOf(
        ConflictException,
      );

      finishMove();
      await waitForIdle(h.service, 5000);
      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'store',
      });
      expect(h.service.getStatus().running).toBeNull();
      expect(manifestsIn(h.storageDir)).toEqual([]);
      expect(backupDirs(h.storageDir)).toEqual([]);
    });

    it('does not report the attempt finished while its manifest rename is still in flight (#2106)', async () => {
      // A 3-second budget. The rename is called early in the attempt and lands at about 3.3 s, after the abort at 3 s.
      h = await makeReadyHarness({ timeoutMs: 3000 });
      const realRename = fs.promises.rename;
      // Unset until the rename completes. An attempt that reports done before then fails the ordering check below.
      let renamedAt = Number.POSITIVE_INFINITY;
      jest
        .spyOn(fs.promises, 'rename')
        .mockImplementation((from: any, to: any) => {
          if (String(to).endsWith(MANIFEST_NAME)) {
            // The rename starts before the deadline and completes after the abort.
            return new Promise<void>((resolve, reject) => {
              setTimeout(
                () =>
                  realRename(from, to).then(() => {
                    renamedAt = Date.now();
                    resolve();
                  }, reject),
                3300,
              );
            });
          }
          return realRename(from, to);
        });
      await h.service.start(actor);
      await waitForIdle(h.service, 20000);
      const idleAt = Date.now();

      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'manifest',
      });
      // The withdrawal confirms the final state only after the rename settled, so the attempt cannot report earlier.
      expect(idleAt).toBeGreaterThanOrEqual(renamedAt);
      expect(manifestsIn(h.storageDir)).toEqual([]);
    });

    it('withdraws a published manifest when its publishing marker cannot be removed, and fails at publish (#2106)', async () => {
      h = await makeReadyHarness();
      const realRm = fs.promises.rm;
      jest
        .spyOn(fs.promises, 'rm')
        .mockImplementation(async (target: any, options: any) => {
          if (String(target).endsWith(PUBLISHING_MARKER))
            throw new Error('storage refused the delete');
          return realRm(target, options);
        });
      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'publish',
      });
      expect(manifestsIn(h.storageDir)).toEqual([]);
      expect(backupDirs(h.storageDir)).toEqual([]);
      expect(await h.service.listBackups()).toMatchObject({
        state: 'ok',
        backups: [],
      });
    });

    it('fails at archive when the plaintext parts cannot be removed, and publishes nothing (#2106)', async () => {
      h = await makeReadyHarness();
      const realRm = fs.promises.rm;
      jest
        .spyOn(fs.promises, 'rm')
        .mockImplementation(async (target: any, options: any) => {
          if (String(target).endsWith('erp_db.dump'))
            throw new Error('storage refused the delete');
          return realRm(target, options);
        });
      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'archive',
        error: 'Could not remove the plaintext parts',
      });
      expect(manifestsIn(h.storageDir)).toEqual([]);
    });

    it('a marker removal that reports an error after the delete is a committed Backup, not a failure, and nothing is withdrawn (#2106)', async () => {
      h = await makeReadyHarness();
      const realRm = fs.promises.rm;
      const manifestRemovals: string[] = [];
      jest
        .spyOn(fs.promises, 'rm')
        .mockImplementation(async (target: any, options: any) => {
          if (String(target).endsWith(PUBLISHING_MARKER)) {
            await realRm(target, options);
            throw new Error('storage reported an error after the delete');
          }
          if (String(target).endsWith(MANIFEST_NAME)) {
            manifestRemovals.push(String(target));
            throw new Error('storage refused the delete');
          }
          return realRm(target, options);
        });
      await h.service.start(actor);
      await waitForIdle(h.service);

      // The marker is confirmed absent, so the publication is committed. The manifest is never withdrawn.
      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'succeeded',
      });
      expect(manifestRemovals).toEqual([]);
      expect(manifestsIn(h.storageDir)).toHaveLength(1);
      expect(await h.service.listBackups()).toMatchObject({
        state: 'ok',
        backups: [{ recoveryPoint: expect.any(String) }],
      });
    });

    it('publishes nothing when packaging fails, and keeps unarchiveed contents out of Backup storage (#2111)', async () => {
      h = await makeReadyHarness();
      h.runner.on('tar-package', () => {
        throw new Error('scripted tar failure');
      });
      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'archive',
      });
      expect(manifestsIn(h.storageDir)).toEqual([]);
      const plaintext = [
        'erp_db.dump',
        'globals.sql',
        'uploads.tar',
        'backup.tar',
      ];
      const leftover = ['', '.tmp'].flatMap((dir) =>
        fs.existsSync(path.join(h.storageDir, dir))
          ? fs.readdirSync(path.join(h.storageDir, dir))
          : [],
      );
      expect(leftover.filter((name) => plaintext.includes(name))).toEqual([]);
    });

    it('holds the lock until a manifest rename that outlived the deadline settles, then withdraws what it committed (#2106)', async () => {
      h = await makeReadyHarness({ timeoutMs: 300 });
      const realRename = fs.promises.rename;
      let finishRename: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        finishRename = resolve;
      });
      jest
        .spyOn(fs.promises, 'rename')
        .mockImplementation(async (from: any, to: any) => {
          if (String(to).endsWith(MANIFEST_NAME)) {
            // The rename commits although the attempt has stopped waiting for it, and settles only when released.
            await realRename(from, to);
            await held;
            return;
          }
          return realRename(from, to);
        });
      await h.service.start(actor);
      await new Promise((resolve) => setTimeout(resolve, 500));

      expect(h.service.getStatus().running).not.toBeNull();
      expect(manifestsIn(h.storageDir)).toHaveLength(1);

      finishRename();
      await waitForIdle(h.service, 5000);
      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'manifest',
      });
      expect(h.service.getStatus().running).toBeNull();
      expect(manifestsIn(h.storageDir)).toEqual([]);
      expect(backupDirs(h.storageDir)).toEqual([]);
    });

    it('reports an unconfirmed withdrawal, keeps the lock, and refuses Backups until restart (#2106)', async () => {
      h = await makeReadyHarness({ timeoutMs: 300 });
      const error = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      const realRename = fs.promises.rename;
      const realRm = fs.promises.rm;
      let finishRename: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        finishRename = resolve;
      });
      jest
        .spyOn(fs.promises, 'rename')
        .mockImplementation(async (from: any, to: any) => {
          if (String(to).endsWith(MANIFEST_NAME)) {
            await realRename(from, to);
            await held;
            return;
          }
          return realRename(from, to);
        });
      jest
        .spyOn(fs.promises, 'rm')
        .mockImplementation(async (target: any, options: any) => {
          if (String(target).endsWith(MANIFEST_NAME))
            throw new Error('storage refused the delete');
          return realRm(target, options);
        });
      await h.service.start(actor);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(h.service.getStatus().running).not.toBeNull();

      finishRename();
      await waitFor(() => h.service.getStatus().lastAttempt !== null, 5000);

      const recoveryPoint = h.service.getStatus().lastAttempt!.recoveryPoint;
      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'manifest',
        error:
          'The manifest of this failed Backup could not be confirmed removed',
      });
      // The status tells the operator, but the module does not pretend the manifest is gone.
      expect(manifestsIn(h.storageDir)).toEqual([recoveryPoint]);
      expect(h.service.getStatus().unresolvedWarning).toContain(recoveryPoint!);
      // Its publication is unresolved, so it is not listed, not Verified, and not counted for the RPO.
      expect(await h.service.listBackups()).toMatchObject({
        state: 'ok',
        backups: [],
      });
      // The lock is kept, so nothing starts and retention does not run until the process restarts.
      expect(h.service.getStatus().running).not.toBeNull();
      expect(h.service.getStatus().lastRetention).toBeNull();
      await expect(h.service.start(actor)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('could not be confirmed removed'),
      );
    });

    it('holds the lock while a retention listing has not settled, then releases it once the listing settles (#2106)', async () => {
      h = await makeReadyHarness({ timeoutMs: 400 });
      const realReaddir = fs.promises.readdir;
      let finishListing: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        finishListing = resolve;
      });
      jest.spyOn(fs.promises, 'readdir').mockImplementation((async (
        ...args: any[]
      ) => {
        await held;
        return (realReaddir as any)(...args);
      }) as any);
      await h.service.start(actor);
      await new Promise((resolve) => setTimeout(resolve, 600));

      // Past the deadline the listing has not settled, so the lock is still held and nothing else can start.
      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'succeeded',
      });
      expect(h.service.getStatus().running).not.toBeNull();
      await expect(h.service.start(actor)).rejects.toBeInstanceOf(
        ConflictException,
      );

      finishListing();
      await waitForIdle(h.service, 5000);
      expect(h.service.getStatus().lastRetention).toMatchObject({
        result: 'failed',
      });
      expect(h.service.getStatus().running).toBeNull();
    });

    it('ends a hung database call at the deadline, releases the lock, and reports the attempt failed (#2106)', async () => {
      h = await makeReadyHarness({
        dataSource: hangingDataSource(),
        timeoutMs: 300,
      });
      const started = Date.now();
      await h.service.start(actor);
      await waitForIdle(h.service, 5000);

      expect(Date.now() - started).toBeLessThan(900);
      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'snapshot',
      });
      expect(h.service.getStatus().running).toBeNull();
      expect(h.runner.calls.some((call) => call.command === 'pg_dump')).toBe(
        false,
      );
    });

    it('asks a database connection that is still busy at the deadline to end, which stops its query', async () => {
      const destroyed: unknown[] = [];
      h = await makeReadyHarness({
        dataSource: hangingDataSource((reason) => destroyed.push(reason)),
        timeoutMs: 400,
      });
      await h.service.start(actor);
      await waitForIdle(h.service, 5000);

      expect(destroyed).toHaveLength(1);
      expect(destroyed[0]).toBeInstanceOf(Error);
      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'snapshot',
      });
    });

    it('holds the lock until a cancelled database connection has closed, and alarms while it has not (#2106)', async () => {
      // A real socket that stays open until the test closes it. Destroy is stubbed so only the close releases it.
      const socket = new net.Socket();
      const destroy = jest
        .spyOn(socket, 'destroy')
        .mockImplementation(() => socket as any);
      const error = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      h = await makeReadyHarness({
        dataSource: hangingDataSource(undefined, {
          databaseConnection: { connection: { stream: socket } },
        }),
        timeoutMs: 400,
      });
      await h.service.start(actor);
      await waitFor(
        () =>
          error.mock.calls.some(([message]) =>
            String(message).includes('A database connection has not settled'),
          ),
        5000,
      );

      expect(h.service.getStatus().running).not.toBeNull();
      expect(h.service.getStatus().lastAttempt).toBeNull();
      await expect(h.service.start(actor)).rejects.toBeInstanceOf(
        ConflictException,
      );

      socket.emit('close');
      await waitForIdle(h.service, 5000);
      expect(destroy).toHaveBeenCalled();
      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'snapshot',
      });
      expect(h.service.getStatus().running).toBeNull();
    });

    it('asks a database release that is still pending to end at the deadline, and holds the lock until the release settles (#2106)', async () => {
      const error = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      let finishRelease: () => void = () => undefined;
      const released = new Promise<void>((resolve) => {
        finishRelease = resolve;
      });
      const endRequests: unknown[] = [];
      // The socket closes when it is destroyed. A release that finishes after the deadline must not count as returned.
      const socket = new net.Socket();
      const destroy = jest.spyOn(socket, 'destroy').mockImplementation(() => {
        socket.emit('close');
        return socket as any;
      });
      const dataSource = {
        createQueryRunner: () => ({
          isTransactionActive: false,
          connect: async () => undefined,
          startTransaction: async () => undefined,
          query: async (sql: string) =>
            sql.includes('pg_export_snapshot')
              ? [{ id: '00000003-0000001B-1' }]
              : [],
          commitTransaction: async () => undefined,
          rollbackTransaction: async () => undefined,
          release: () => released,
          releasePostgresConnection: async (reason: unknown) => {
            endRequests.push(reason);
          },
          manager: { find: async () => [] },
          databaseConnection: { connection: { stream: socket } },
        }),
      };
      h = await makeReadyHarness({ dataSource, timeoutMs: 600 });
      await h.service.start(actor);
      await waitFor(
        () =>
          error.mock.calls.some(([message]) =>
            String(message).includes(
              'A database connection release has not settled',
            ),
          ),
        5000,
      );

      // The deadline asked the connection to end, and the release has not returned, so the lock is still held.
      expect(endRequests).toHaveLength(1);
      expect(h.service.getStatus().running).not.toBeNull();
      expect(h.service.getStatus().lastAttempt).toBeNull();

      finishRelease();
      await waitForIdle(h.service, 5000);
      expect(destroy).toHaveBeenCalled();
      // The deadline stopped the attempt before its next step.
      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'globals',
        error: 'Timed out after 20 minutes',
      });
      expect(h.service.getStatus().running).toBeNull();
    });

    it('never closes a database connection that was already returned to the pool, even when the deadline passes later (#2106)', async () => {
      const socket = new net.Socket();
      const destroy = jest
        .spyOn(socket, 'destroy')
        .mockImplementation(() => socket as any);
      const dataSource = {
        createQueryRunner: () => ({
          isTransactionActive: false,
          connect: async () => undefined,
          startTransaction: async () => undefined,
          query: async (sql: string) =>
            sql.includes('pg_export_snapshot')
              ? [{ id: '00000003-0000001B-1' }]
              : [],
          commitTransaction: async () => undefined,
          rollbackTransaction: async () => undefined,
          release: async () => undefined,
          manager: { find: async () => [] },
          databaseConnection: { connection: { stream: socket } },
        }),
      };
      h = await makeReadyHarness({ dataSource, timeoutMs: 500 });
      // The connection is returned at once. The deadline then passes during a later step.
      h.runner.on('pg_dumpall', async (spec) => {
        await new Promise((resolve) => setTimeout(resolve, 700));
        fs.writeFileSync(spec.stdoutPath!, 'CREATE ROLE erp_app;\n', {
          mode: 0o600,
        });
        return { stdout: '' };
      });
      await h.service.start(actor);
      await waitForIdle(h.service, 5000);

      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'globals',
      });
      expect(destroy).not.toHaveBeenCalled();
    });

    it('aborts at the whole budget, not the budget less its reserve, so an operation finishing in that window still succeeds (#2106)', async () => {
      h = await makeReadyHarness({ timeoutMs: 10_000 });
      h.runner.on('pg_dump', async (spec) => {
        // Finishes at 90% of the budget. The budget less its 20% reserve would have cut it off at 80%.
        await new Promise((resolve) => setTimeout(resolve, 9000));
        fs.writeFileSync(spec.stdoutPath!, 'SCRIPTED-DUMP', { mode: 0o600 });
        return { stdout: '' };
      });
      await h.service.start(actor);
      await waitForIdle(h.service, 15000);

      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'succeeded',
      });
    }, 20000);

    it('uses the 20-minute hard timeout', () => {
      expect(BACKUP_TIMEOUT_MS).toBe(20 * 60 * 1000);
    });

    it('states the enforced timeout in its message, derived from the same constant', () => {
      expect(new BackupTimeoutError().message).toBe(
        'Timed out after 20 minutes',
      );
      expect(new BackupTimeoutError().message).toBe(
        `Timed out after ${BACKUP_TIMEOUT_MS / 60_000} minutes`,
      );
    });
  });

  describe('the publication commit (#2106)', () => {
    it('leaves a publication unknown when its marker removal is rejected and the marker cannot be read: nothing is withdrawn', async () => {
      h = await makeReadyHarness();
      const error = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation(() => undefined);
      const realRm = fs.promises.rm;
      const realLstat = fs.promises.lstat;
      const manifestRemovals: string[] = [];
      jest
        .spyOn(fs.promises, 'rm')
        .mockImplementation(async (target: any, options: any) => {
          if (String(target).endsWith(PUBLISHING_MARKER))
            throw new Error('storage refused the delete');
          if (String(target).endsWith(MANIFEST_NAME))
            manifestRemovals.push(String(target));
          return realRm(target, options);
        });
      jest
        .spyOn(fs.promises, 'lstat')
        .mockImplementation(async (target: any, options: any) => {
          if (String(target).endsWith(PUBLISHING_MARKER)) throw eio();
          return realLstat(target, options);
        });

      await h.service.start(actor);
      await waitFor(() => h.service.getStatus().lastAttempt !== null, 5000);

      const recoveryPoint = h.service.getStatus().lastAttempt!.recoveryPoint!;
      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'publish',
        error:
          'The publication of this Backup could not be confirmed: its publishing marker could not be checked',
      });
      // Neither withdrawn nor assumed failed: the manifest and the marker are exactly as the failure left them.
      expect(manifestRemovals).toEqual([]);
      expect(manifestsIn(h.storageDir)).toEqual([recoveryPoint]);
      expect(
        fs.existsSync(
          path.join(h.storageDir, recoveryPoint, PUBLISHING_MARKER),
        ),
      ).toBe(true);
      expect(h.service.getStatus().unresolvedWarning).toContain(recoveryPoint);
      // Not listed and not counted for the RPO. The lock is kept, so retention does not run and nothing starts.
      expect(await h.service.listBackups()).toMatchObject({
        state: 'ok',
        backups: [],
      });
      expect(h.service.getStatus().running).not.toBeNull();
      expect(h.service.getStatus().lastRetention).toBeNull();
      await expect(h.service.start(actor)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('publishing marker could not be checked'),
      );
    });

    it('a commit that started before the deadline counts however late it completes, and the lock holds until it settles', async () => {
      h = await makeReadyHarness({ timeoutMs: 400 });
      const realRm = fs.promises.rm;
      jest
        .spyOn(fs.promises, 'rm')
        .mockImplementation(async (target: any, options: any) => {
          if (String(target).endsWith(PUBLISHING_MARKER))
            await new Promise((resolve) => setTimeout(resolve, 700));
          return realRm(target, options);
        });
      await h.service.start(actor);
      await new Promise((resolve) => setTimeout(resolve, 600));

      // Past the deadline the commit is still running, so the lock is held and nothing else can start.
      expect(h.service.getStatus().running).not.toBeNull();
      expect(h.service.getStatus().lastAttempt).toBeNull();
      await expect(h.service.start(actor)).rejects.toBeInstanceOf(
        ConflictException,
      );

      await waitForIdle(h.service, 5000);
      // The commit completed after the deadline and is not undone: the Backup is published.
      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'succeeded',
      });
      expect(h.service.getStatus().running).toBeNull();
      expect(manifestsIn(h.storageDir)).toHaveLength(1);
      expect(await h.service.listBackups()).toMatchObject({
        state: 'ok',
        backups: [
          expect.objectContaining({ recoveryPoint: expect.any(String) }),
        ],
      });
    });

    it('does not start the commit once the deadline has passed, so the marker is never removed and the publication is withdrawn', async () => {
      h = await makeReadyHarness({ timeoutMs: 300 });
      const realReadFile = fs.promises.readFile;
      const realRm = fs.promises.rm;
      let markerRemovals = 0;
      jest
        .spyOn(fs.promises, 'readFile')
        .mockImplementation(async (target: any, options: any): Promise<any> => {
          // The manifest read-back outlives the deadline, so the attempt is aborted before it reaches the commit.
          if (String(target).endsWith(MANIFEST_NAME))
            await new Promise((resolve) => setTimeout(resolve, 600));
          return realReadFile(target, options);
        });
      jest
        .spyOn(fs.promises, 'rm')
        .mockImplementation(async (target: any, options: any) => {
          if (String(target).endsWith(PUBLISHING_MARKER)) markerRemovals += 1;
          return realRm(target, options);
        });
      await h.service.start(actor);
      await waitForIdle(h.service, 5000);

      expect(markerRemovals).toBe(0);
      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'publish',
      });
      expect(manifestsIn(h.storageDir)).toEqual([]);
      expect(await h.service.listBackups()).toMatchObject({
        state: 'ok',
        backups: [],
      });
    });

    it('reports a flush the storage did not confirm after the commit, keeps the Backup, and never rolls it back or recreates the marker', async () => {
      h = await makeReadyHarness();
      const realRm = fs.promises.rm;
      const realOpen = fs.promises.open;
      let committed = false;
      jest
        .spyOn(fs.promises, 'rm')
        .mockImplementation(async (target: any, options: any) => {
          const result = await realRm(target, options);
          if (String(target).endsWith(PUBLISHING_MARKER)) committed = true;
          return result;
        });
      // Only the directory flush after the commit is refused. Every flush before it succeeds.
      jest
        .spyOn(fs.promises, 'open')
        .mockImplementation(async (target: any, flags: any, mode: any) => {
          if (
            committed &&
            flags === 'r' &&
            fs.statSync(String(target)).isDirectory()
          )
            throw eio();
          return realOpen(target, flags, mode);
        });
      await h.service.start(actor);
      await waitForIdle(h.service);

      const status = h.service.getStatus();
      const recoveryPoint = status.lastAttempt!.recoveryPoint!;
      expect(status.lastAttempt).toMatchObject({ result: 'succeeded' });
      expect(status.durabilityWarning).toContain(recoveryPoint);
      expect(status.unresolvedWarning).toBeNull();
      expect(
        fs.existsSync(
          path.join(h.storageDir, recoveryPoint, PUBLISHING_MARKER),
        ),
      ).toBe(false);
      expect(manifestsIn(h.storageDir)).toEqual([recoveryPoint]);
      expect(await h.service.listBackups()).toMatchObject({
        state: 'ok',
        backups: [{ recoveryPoint }],
      });
    });
  });

  describe('restart, startup cleanup and status', () => {
    it('reads "no attempt since restart" for a new service instance', () => {
      const status = h.service.getStatus();
      expect(status.noAttemptSinceRestart).toBe(true);
      expect(status.lastAttempt).toBeNull();
    });

    it('clears only .tmp at startup and keeps completed Backups', async () => {
      const tmp = path.join(h.storageDir, '.tmp', 'stale-attempt');
      const completed = path.join(h.storageDir, '20260101T000000000Z');
      fs.mkdirSync(tmp, { recursive: true });
      fs.writeFileSync(path.join(tmp, 'erp_db.dump'), 'plaintext');
      fs.mkdirSync(completed, { recursive: true });
      fs.writeFileSync(path.join(completed, ARCHIVE_NAME), 'ciphertext');

      await h.service.prepareStartup();

      expect(fs.existsSync(path.join(h.storageDir, '.tmp'))).toBe(false);
      expect(fs.readFileSync(path.join(completed, ARCHIVE_NAME), 'utf8')).toBe(
        'ciphertext',
      );
      expect(h.service.getStatus().startup).toBe('ready');
    });

    it('does not clear .tmp while the environment is held, and still refuses Backups', async () => {
      h = await makeReadyHarness({
        recovery: loadRecoveryHold({ BACKUP_RECOVERY_ENVIRONMENT: 'true' }),
      });
      const tmp = path.join(h.storageDir, '.tmp', 'kept');
      fs.mkdirSync(tmp, { recursive: true });
      await h.service.prepareStartup();
      expect(fs.existsSync(tmp)).toBe(true);
      await expect(h.service.start(actor)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });

    // Root can write to any directory, so the unwritable case needs a non-root user.
    (process.getuid?.() !== 0 ? it : it.skip)(
      'does not start Backups when startup cleanup fails, and reports it (#2111)',
      async () => {
        const locked = path.join(h.storageDir, '.tmp', 'locked');
        fs.mkdirSync(locked, { recursive: true });
        fs.writeFileSync(path.join(locked, 'erp_db.dump'), 'plaintext');
        fs.chmodSync(locked, 0o500);
        try {
          await h.service.prepareStartup();
          expect(h.service.getStatus().startup).toBe('failed');
          await expect(h.service.start(actor)).rejects.toThrow(
            'Temporary Backup files could not be cleared',
          );
          await expect(h.service.start(actor)).rejects.toBeInstanceOf(
            ServiceUnavailableException,
          );
        } finally {
          fs.chmodSync(locked, 0o700);
        }
      },
    );

    it('refuses a .tmp that is a symlink to a directory outside Backup storage, and leaves that directory alone (#2106)', async () => {
      const outside = path.join(h.root, 'outside');
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(outside, 'keep.txt'), 'not ours');
      fs.symlinkSync(outside, path.join(h.storageDir, '.tmp'), 'dir');

      await h.service.prepareStartup();

      expect(h.service.getStatus()).toMatchObject({ startup: 'failed' });
      expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe(
        'not ours',
      );
    });

    it('removes a symlink inside .tmp without following it, so a completed Backup it points at survives (#2106)', async () => {
      const completed = path.join(h.storageDir, '20260101T000000000Z');
      fs.mkdirSync(completed, { recursive: true });
      fs.writeFileSync(path.join(completed, ARCHIVE_NAME), 'ciphertext');
      fs.mkdirSync(path.join(h.storageDir, '.tmp'), { recursive: true });
      fs.symlinkSync(completed, path.join(h.storageDir, '.tmp', 'link'), 'dir');

      await h.service.prepareStartup();

      expect(h.service.getStatus().startup).toBe('ready');
      expect(fs.existsSync(path.join(h.storageDir, '.tmp'))).toBe(false);
      expect(fs.readFileSync(path.join(completed, ARCHIVE_NAME), 'utf8')).toBe(
        'ciphertext',
      );
    });
  });

  describe('listing', () => {
    it('reports each listed Backup its manifest check results, without a decryption field (story 38)', async () => {
      seedBackup(h.storageDir, '20260101T000000000Z');
      const listing = await h.service.listBackups();
      expect(listing.state).toBe('ok');
      if (listing.state !== 'ok') return;
      expect(listing.backups[0].checks).toEqual({
        uploadsReferences: 'passed',
        dumpReadable: 'passed',
        applicationRoleInGlobals: 'passed',
      });
    });

    it('excludes directories without a manifest and reports malformed ones separately', async () => {
      seedBackup(h.storageDir, '20260101T000000000Z');
      // An incomplete attempt: an archive and no manifest.
      fs.mkdirSync(path.join(h.storageDir, '20260102T000000000Z'));
      fs.writeFileSync(
        path.join(h.storageDir, '20260102T000000000Z', ARCHIVE_NAME),
        'orphan archive',
      );
      // A manifest that does not parse.
      fs.mkdirSync(path.join(h.storageDir, '20260103T000000000Z'));
      fs.writeFileSync(
        path.join(h.storageDir, '20260103T000000000Z', MANIFEST_NAME),
        '{not json',
      );
      // A manifest whose archive is missing.
      seedBackup(h.storageDir, '20260104T000000000Z');
      fs.rmSync(path.join(h.storageDir, '20260104T000000000Z', ARCHIVE_NAME));

      const listing = await h.service.listBackups();
      expect(listing.state).toBe('ok');
      if (listing.state !== 'ok') return;
      expect(listing.backups.map((b) => b.recoveryPoint)).toEqual([
        '20260101T000000000Z',
      ]);
      expect(listing.malformed).toEqual([
        {
          recoveryPoint: '20260104T000000000Z',
          reason: `${ARCHIVE_NAME} is missing`,
        },
        {
          recoveryPoint: '20260103T000000000Z',
          reason: 'manifest is not valid JSON',
        },
      ]);
    });

    it('lists the Backups in newest-first order', async () => {
      seedBackup(h.storageDir, '20260101T000000000Z');
      seedBackup(h.storageDir, '20260103T000000000Z');
      seedBackup(h.storageDir, '20260102T000000000Z');
      const listing = await h.service.listBackups();
      expect(
        listing.state === 'ok' && listing.backups.map((b) => b.recoveryPoint),
      ).toEqual([
        '20260103T000000000Z',
        '20260102T000000000Z',
        '20260101T000000000Z',
      ]);
    });

    it('reports unreadable storage as unavailable, never as an empty list', async () => {
      jest
        .spyOn(fs.promises, 'readdir')
        .mockRejectedValue(
          Object.assign(new Error('EIO'), { code: 'EIO' }) as never,
        );
      const listing = await h.service.listBackups();
      expect(listing).toMatchObject({
        state: 'unavailable',
        reason: 'Backup storage is unavailable',
      });
      expect(JSON.stringify(listing)).not.toContain(h.storageDir);
    });

    it('status polling never lists Backup storage', async () => {
      const readdir = jest.spyOn(fs.promises, 'readdir');
      h.service.getStatus();
      h.service.getStatus();
      expect(readdir).not.toHaveBeenCalled();
    });
  });

  describe('retention (#2111)', () => {
    it('runs retention after the Backup, while the lock is still held, and records the result', async () => {
      let releaseList!: () => void;
      const listGate = new Promise<void>((resolve) => {
        releaseList = resolve;
      });
      const realReaddir = fs.promises.readdir;
      jest
        .spyOn(fs.promises, 'readdir')
        .mockImplementation(async (...args: any[]) => {
          await listGate;
          return (realReaddir as any)(...args);
        });

      await h.service.start(actor);
      await waitFor(() => h.service.getStatus().lastAttempt !== null);
      // The attempt has finished and retention is waiting on storage: the lock must still be held.
      expect(h.service.getStatus().running).not.toBeNull();
      expect(h.service.getStatus().lastRetention).toBeNull();
      await expect(h.service.start(actor)).rejects.toBeInstanceOf(
        ConflictException,
      );

      releaseList();
      await waitForIdle(h.service);
      expect(h.service.getStatus().lastAttempt?.result).toBe('succeeded');
      expect(h.service.getStatus().lastRetention).toMatchObject({
        result: 'succeeded',
        expiredBackups: 0,
      });
    });

    it('keeps the Backup it just published, which is the newest Verified Backup', async () => {
      await h.service.start(actor);
      await waitForIdle(h.service);
      const listing = await h.service.listBackups();
      expect(listing.state === 'ok' && listing.backups).toHaveLength(1);
    });

    it('records a retention failure separately and never changes the Backup result', async () => {
      jest
        .spyOn(fs.promises, 'readdir')
        .mockRejectedValue(new Error('EIO') as never);

      await h.service.start(actor);
      await waitForIdle(h.service);

      const status = h.service.getStatus();
      expect(status.lastAttempt).toMatchObject({
        result: 'succeeded',
        failedStep: null,
      });
      expect(status.lastRetention).toMatchObject({
        result: 'failed',
        failedStep: 'list',
        message: 'Backup storage is unavailable',
      });
      expect(JSON.stringify(status)).not.toContain(h.storageDir);
    });

    it('still runs retention after a failed Backup, so abandoned attempts are cleaned up', async () => {
      h.runner.fail('pg_dump', 1);
      await h.service.start(actor);
      await waitForIdle(h.service);
      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'dump',
      });
      expect(h.service.getStatus().lastRetention).toMatchObject({
        result: 'succeeded',
      });
    });

    it('holds retention in a recovery environment: no storage calls for it, and the hold is recorded', async () => {
      h = await makeReadyHarness({
        recovery: loadRecoveryHold({ BACKUP_RECOVERY_ENVIRONMENT: 'true' }),
      });
      const readdir = jest.spyOn(fs.promises, 'readdir');

      // A manual start is refused in this environment (#2113), so the retention guard is exercised directly.
      // Retention deletes, so it refuses on its own account rather than relying on how it was reached.
      await (
        h.service as unknown as {
          runRetention(signal: AbortSignal): Promise<void>;
        }
      ).runRetention(new AbortController().signal);

      expect(h.service.getStatus().lastRetention).toMatchObject({
        result: 'skipped',
      });
      expect(h.service.getStatus().lastRetention?.message).toContain(
        'recovery environment',
      );
      expect(readdir).not.toHaveBeenCalled();
    });

    it('runs retention once the recovery hold is released by the operator', async () => {
      const hold = loadRecoveryHold({
        BACKUP_RECOVERY_ENVIRONMENT: 'true',
        BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION: 'true',
      });
      h = await makeReadyHarness({ recovery: hold });

      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(h.service.getStatus().lastRetention).toMatchObject({
        result: 'succeeded',
      });
    });

    it('skips retention entirely under invalid settings and records the skip, touching no Backup storage', async () => {
      h = await makeReadyHarness({
        stored: {
          state: 'invalid',
          errors: [
            {
              field: 'retentionDailyCount',
              message: 'Daily count must be a whole number',
            },
          ],
          values: {},
        } as any,
      });
      const readdir = jest.spyOn(fs.promises, 'readdir');

      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(h.service.getStatus().lastAttempt?.result).toBe('succeeded');
      expect(h.service.getStatus().lastRetention).toMatchObject({
        result: 'skipped',
      });
      // The Backup's own steps never list the directory, so no listing means retention made none.
      expect(readdir).not.toHaveBeenCalled();
    });
  });

  describe('an unfinished publication at restart (#2106)', () => {
    it('refuses Backups after a startup that found storage unavailable, until a later startup has checked publications (#2106)', async () => {
      const away = `${h.storageDir}-away`;
      fs.renameSync(h.storageDir, away);
      await h.service.prepareStartup();
      fs.renameSync(away, h.storageDir);

      const refused = await h.service
        .start(actor)
        .catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(ServiceUnavailableException);
      expect((refused as Error).message).toContain(
        'have not been checked since startup',
      );

      await h.service.prepareStartup();
      await h.service.start(actor);
      await waitForIdle(h.service);
      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'succeeded',
      });
    });

    // A crash after the manifest rename leaves a complete-looking Backup, with the publishing marker still in place.
    const leaveUnfinishedPublication = (recoveryPoint: string): void => {
      seedBackup(h.storageDir, recoveryPoint);
      fs.writeFileSync(
        path.join(h.storageDir, recoveryPoint, PUBLISHING_MARKER),
        '',
      );
    };

    it('withdraws a publication that never finished, so a restart cannot turn it into a Backup', async () => {
      const recoveryPoint = '20261126T180000000Z';
      leaveUnfinishedPublication(recoveryPoint);
      expect(await h.service.listBackups()).toMatchObject({
        state: 'ok',
        backups: [],
      });

      await h.service.prepareStartup();

      // The manifest is gone and the marker is removed. What is left is an incomplete attempt, as retention expects.
      expect(manifestsIn(h.storageDir)).toEqual([]);
      expect(
        fs.existsSync(
          path.join(h.storageDir, recoveryPoint, PUBLISHING_MARKER),
        ),
      ).toBe(false);
      expect(
        fs.existsSync(path.join(h.storageDir, recoveryPoint, ARCHIVE_NAME)),
      ).toBe(true);
      expect(h.service.getStatus().startup).toBe('ready');
      expect(await h.service.listBackups()).toMatchObject({
        state: 'ok',
        backups: [],
        malformed: [],
      });
    });

    it('refuses Backups at restart when an unfinished publication cannot be withdrawn (#2106)', async () => {
      leaveUnfinishedPublication('20261126T180000000Z');
      const realRm = fs.promises.rm;
      jest
        .spyOn(fs.promises, 'rm')
        .mockImplementation(async (target: any, options: any) => {
          if (String(target).endsWith(MANIFEST_NAME))
            throw new Error('storage refused the delete');
          return realRm(target, options);
        });

      await h.service.prepareStartup();

      expect(h.service.getStatus().startup).toBe('failed');
      expect(h.service.getStatus().startupError).toContain(
        'could not be withdrawn',
      );
      await expect(h.service.start(actor)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(await h.service.listBackups()).toMatchObject({
        state: 'ok',
        backups: [],
      });
    });

    it('a marker whose directory entry is not flushed stops the publication before any manifest byte is written (#2106)', async () => {
      h = await makeReadyHarness();
      const realOpen = fs.promises.open;
      const manifestWrites: string[] = [];
      let refused = false;
      jest
        .spyOn(fs.promises, 'open')
        .mockImplementation(async (target: any, flags: any, mode: any) => {
          if (String(target).endsWith(MANIFEST_TEMP_NAME) && flags === 'wx')
            manifestWrites.push(String(target));
          // The first flush of the directory after the marker is created is refused. Later flushes, such as the withdrawal's, succeed.
          if (
            !refused &&
            flags === 'r' &&
            fs.existsSync(path.join(String(target), PUBLISHING_MARKER))
          ) {
            refused = true;
            throw eio();
          }
          return realOpen(target, flags, mode);
        });
      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'manifest',
      });
      expect(manifestWrites).toEqual([]);
      expect(manifestsIn(h.storageDir)).toEqual([]);
      expect(await h.service.listBackups()).toMatchObject({
        state: 'ok',
        backups: [],
      });
    });

    it('restart lists an unknown publication whose marker was removed, once it passes the normal Backup validation (#2106)', async () => {
      const realRm = fs.promises.rm;
      const realLstat = fs.promises.lstat;
      jest
        .spyOn(fs.promises, 'rm')
        .mockImplementation(async (target: any, options: any) => {
          if (String(target).endsWith(PUBLISHING_MARKER)) {
            await realRm(target, options);
            throw new Error('storage reported an error after the delete');
          }
          return realRm(target, options);
        });
      jest
        .spyOn(fs.promises, 'lstat')
        .mockImplementation(async (target: any, options: any) => {
          if (String(target).endsWith(PUBLISHING_MARKER)) throw eio();
          return realLstat(target, options);
        });
      await h.service.start(actor);
      await waitFor(() => h.service.getStatus().lastAttempt !== null, 5000);
      const recoveryPoint = h.service.getStatus().lastAttempt!.recoveryPoint!;
      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'publish',
      });

      // The restart reads the state from storage. The marker is absent, so the directory is judged as a completed Backup.
      jest.restoreAllMocks();
      const restarted = new BackupService(
        h.options,
        h.service['dataSource'],
        h.postgresClient as any,
        h.auditLog as any,
        h.settings as any,
      );
      await restarted.prepareStartup();

      expect(restarted.getStatus().startup).toBe('ready');
      expect(await restarted.listBackups()).toMatchObject({
        state: 'ok',
        backups: [{ recoveryPoint }],
      });
      expect(manifestsIn(h.storageDir)).toEqual([recoveryPoint]);
    });

    it('restart refuses Backups when an unfinished publication cannot be read, and does not list it (#2106)', async () => {
      leaveUnfinishedPublication('20261126T180000000Z');
      const realLstat = fs.promises.lstat;
      jest
        .spyOn(fs.promises, 'lstat')
        .mockImplementation(async (target: any, options: any) => {
          if (String(target).endsWith(PUBLISHING_MARKER)) throw eio();
          return realLstat(target, options);
        });

      await h.service.prepareStartup();

      expect(h.service.getStatus().startup).toBe('failed');
      expect(h.service.getStatus().startupError).toContain(
        'could not be withdrawn or checked',
      );
      await expect(h.service.start(actor)).rejects.toThrow(
        'could not be withdrawn or checked',
      );
      await expect(h.service.start(actor)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(await h.service.listBackups()).toMatchObject({
        state: 'ok',
        backups: [],
      });
      // Nothing was withdrawn while the state was unknown.
      expect(manifestsIn(h.storageDir)).toEqual(['20261126T180000000Z']);
    });
  });
});

describe('database connection compatibility (#2106)', () => {
  // A runner from a data source that is never initialised: nothing is opened, but it is the class the attempt uses.
  const runnerPrototype = Object.getPrototypeOf(
    new DataSource({ type: 'postgres' }).createQueryRunner(),
  );

  it('the installed TypeORM query runner provides releasePostgresConnection, the method the attempt calls at the deadline (shape check)', () => {
    expect(typeof runnerPrototype.releasePostgresConnection).toBe('function');
  });

  it('the installed TypeORM query runner reads its pg client from databaseConnection, the field the attempt reads (shape check)', () => {
    expect(runnerPrototype.connect.toString()).toContain('databaseConnection');
  });

  it('the installed pg client keeps its socket on connection.stream, a net.Socket, the field the attempt destroys (shape check)', () => {
    const client = new Client();
    expect(client.connection.stream).toBeInstanceOf(net.Socket);
  });
});
