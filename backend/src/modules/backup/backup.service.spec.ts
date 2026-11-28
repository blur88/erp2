import { jest } from '@jest/globals';
import { ConflictException, Logger, ServiceUnavailableException } from '@nestjs/common';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  AGE_RECIPIENT,
  DB_PASSWORD,
  fakeDataSource,
  Harness,
  makeHarness,
  makeReadyHarness,
  S3_SECRET,
  waitFor,
  waitForIdle,
} from './backup-test-fixtures';
import { buildManifest, archiveKeyFor, manifestKeyFor } from './backup-manifest';
import { BACKUP_TIMEOUT_MS, BackupTimeoutError } from './backup.types';
import { AuditLogService } from '../audit-logs/services/audit-log.service';
import { BackupService } from './backup.service';
import { loadRecoveryHold } from './backup.config';

const actor = { kind: 'manual' as const, userId: 'admin-1', username: 'admin' };

describe('BackupService (#2111)', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await makeReadyHarness();
  });

  afterEach(() => {
    h.cleanup();
    jest.restoreAllMocks();
  });

  /** Seeds a complete Backup directly in the in-memory bucket. */
  async function seedBackup(recoveryPoint: string, archive = Buffer.from('ciphertext')): Promise<void> {
    const { createHash } = await import('node:crypto');
    const manifest = buildManifest({
      recoveryPoint,
      release: '1.2.3',
      serverMajor: 19,
      clientMajor: 19,
      archiveSize: archive.length,
      archiveSha256: createHash('sha256').update(archive).digest('hex'),
      ageRecipient: AGE_RECIPIENT,
    });
    h.client.objects.set(archiveKeyFor(recoveryPoint), archive);
    h.client.objects.set(manifestKeyFor(recoveryPoint), Buffer.from(JSON.stringify(manifest)));
  }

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
      await expect(h.service.start(actor)).rejects.toBeInstanceOf(ConflictException);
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
      const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const saved: any[] = [];
      const repository = {
        create: (dto: object) => ({ ...dto }),
        save: async (row: any) => {
          // Mirrors the production column: entityId is uuid.
          if (row.entityId !== undefined && !UUID.test(row.entityId)) {
            throw new Error(`invalid input syntax for type uuid: "${row.entityId}"`);
          }
          saved.push(row);
          return row;
        },
      };
      const realAudit = new AuditLogService(repository as any);
      const service = new BackupService(h.options, h.service['dataSource'], h.postgresClient as any, realAudit, h.settings as any);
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
      h.auditLog.log.mockRejectedValueOnce(new Error('audit table unavailable'));
      await expect(h.service.start(actor)).resolves.toMatchObject({ attemptId: expect.any(String) });
      await waitForIdle(h.service);
      expect(h.service.getStatus().lastAttempt?.result).toBe('succeeded');
    });

    it('refuses to start when the deployment configuration is incomplete', async () => {
      h.options.config = { configured: false, config: null, missing: ['BACKUP_S3_BUCKET'], invalid: [] };
      await expect(h.service.start(actor)).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(h.service.getStatus().missingSettings).toEqual(['BACKUP_S3_BUCKET']);
    });

    it('refuses a manual start in a recovery environment, names the flag, and starts nothing (#2113)', async () => {
      h = await makeReadyHarness({ recovery: loadRecoveryHold({ BACKUP_RECOVERY_ENVIRONMENT: 'true' }) });
      const attempt = h.service.start(actor);
      await expect(attempt).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(attempt).rejects.toThrow('BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION');
      expect(h.runner.calls).toEqual([]);
      expect(h.client.objects.size).toBe(0);
      expect(h.pings).not.toHaveBeenCalled();
      expect(h.auditLog.log).not.toHaveBeenCalled();
      expect(h.service.getStatus()).toMatchObject({ running: null, lastAttempt: null, recoveryHold: { held: true } });
    });

    it('refuses a manual start when the recovery marker was never set, and names the marker (#2106)', async () => {
      h = await makeReadyHarness({ recovery: loadRecoveryHold({}) });
      const attempt = h.service.start(actor);
      await expect(attempt).rejects.toBeInstanceOf(ServiceUnavailableException);
      await expect(attempt).rejects.toThrow('BACKUP_RECOVERY_ENVIRONMENT');
      expect(h.runner.calls).toEqual([]);
      expect(h.pings).not.toHaveBeenCalled();
    });

    it('starts a manual Backup once the operator sets the allow flag', async () => {
      h = await makeReadyHarness({
        recovery: loadRecoveryHold({ BACKUP_RECOVERY_ENVIRONMENT: 'true', BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION: 'true' }),
      });
      await h.service.start(actor);
      await waitForIdle(h.service);
      expect(h.service.getStatus().lastAttempt).toMatchObject({ result: 'succeeded' });
      // A recovery environment never pings, even once it is allowed to run Backups (#2106, #2113).
      expect(h.pings).not.toHaveBeenCalled();
    });
  });

  describe('a successful Backup', () => {
    it('publishes exactly two objects, with the manifest uploaded last, and lists it', async () => {
      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(h.service.getStatus().lastAttempt).toMatchObject({ result: 'succeeded', failedStep: null });
      const keys = [...h.client.objects.keys()].sort();
      expect(keys).toHaveLength(2);
      expect(keys[0]).toMatch(/^backups\/\d{8}T\d{9}Z\/backup\.tar\.age$/);
      expect(keys[1]).toMatch(/^backups\/\d{8}T\d{9}Z\/manifest\.json$/);
      expect(h.client.putOrder[h.client.putOrder.length - 1]).toMatch(/manifest\.json$/);

      const manifestKey = keys.find((key) => key.endsWith('manifest.json'))!;
      const manifest = JSON.parse(h.client.objects.get(manifestKey)!.toString('utf8'));
      expect(Object.keys(manifest).sort()).toEqual(
        ['age_recipient_fingerprint', 'archive', 'checks', 'format_version', 'postgres', 'recovery_point', 'release'].sort(),
      );
      expect(manifest).toMatchObject({
        format_version: 1,
        release: '1.2.3',
        postgres: { server_major: 19, client_major: 19 },
        checks: { decryption: 'not verified' },
      });
      const archiveKey = keys.find((key) => key.endsWith('backup.tar.age'))!;
      expect(manifest.archive.size).toBe(h.client.objects.get(archiveKey)!.length);

      const manifestText = h.client.objects.get(manifestKey)!.toString('utf8');
      expect(manifestText).not.toContain(S3_SECRET);
      expect(manifestText).not.toContain(DB_PASSWORD);

      const listing = await h.service.listBackups();
      expect(listing).toMatchObject({ state: 'ok', malformed: [] });
      expect(listing.state === 'ok' && listing.backups).toHaveLength(1);
    });

    it('checks the version once per attempt, through the shared PostgreSQL client check', async () => {
      await h.service.start(actor);
      await waitForIdle(h.service);
      expect(h.postgresClient.check).toHaveBeenCalledTimes(1);
    });

    it('records an unreleased Backup and keeps it', async () => {
      h = await makeReadyHarness({ release: { version: 'unreleased', status: 'development', configurationError: null } });
      await h.service.start(actor);
      await waitForIdle(h.service);
      expect(h.service.getStatus().lastAttempt?.result).toBe('succeeded');
      const listing = await h.service.listBackups();
      expect(listing.state === 'ok' && listing.backups[0].release).toBe('unreleased');
    });

    it('logs the step that failed and the storage error name, and no endpoint or key (#2111)', async () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      h.client.hook = (operation) => {
        if (operation === 'put') throw Object.assign(new Error('refused'), { name: 'AccessDenied' });
      };
      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('failed at upload (Backup storage request failed (AccessDenied))'));
      expect(JSON.stringify(warn.mock.calls)).not.toContain(S3_SECRET);
    });

    it('writes the encrypted archive with mode 0600 (#2106)', async () => {
      await h.service.start(actor);
      await waitForIdle(h.service);
      const recoveryPoint = h.service.getStatus().lastAttempt!.recoveryPoint;
      const local = path.join(h.localCopyDir, recoveryPoint, 'backup.tar.age');
      expect(fs.statSync(local).mode & 0o777).toBe(0o600);
    });

    it('never overwrites an existing prefix', async () => {
      h = await makeReadyHarness({ now: () => new Date('2026-11-28T10:15:00.123Z') });
      await h.service.start(actor);
      await waitForIdle(h.service);
      const first = new Map(h.client.objects);
      // The Local copy of the first Backup is gone, so the storage check is what refuses the repeated prefix.
      const rp = h.service.getStatus().lastAttempt!.recoveryPoint!;
      fs.rmSync(path.join(h.localCopyDir, rp), { recursive: true, force: true });

      await h.service.start(actor);
      await waitForIdle(h.service);
      expect(h.service.getStatus().lastAttempt).toMatchObject({ result: 'failed', failedStep: 'upload' });
      expect([...h.client.objects.entries()]).toEqual([...first.entries()]);
    });

    it('refuses a repeated Recovery point at the Local copy and keeps the first Local copy', async () => {
      h = await makeReadyHarness({ now: () => new Date('2026-11-28T10:15:00.123Z') });
      await h.service.start(actor);
      await waitForIdle(h.service);
      const rp = h.service.getStatus().lastAttempt!.recoveryPoint!;
      const firstCopy = fs.readFileSync(path.join(h.localCopyDir, rp, 'backup.tar.age'));
      const first = new Map(h.client.objects);

      await h.service.start(actor);
      await waitForIdle(h.service);
      expect(h.service.getStatus().lastAttempt).toMatchObject({ result: 'failed', failedStep: 'local-copy' });
      expect(fs.readFileSync(path.join(h.localCopyDir, rp, 'backup.tar.age'))).toEqual(firstCopy);
      expect([...h.client.objects.entries()]).toEqual([...first.entries()]);
    });
  });

  describe('child process environment (#2106)', () => {
    it('gives every child process an explicit environment, and none inherits the S3 secret', async () => {
      const saved = process.env.BACKUP_S3_SECRET_ACCESS_KEY;
      process.env.BACKUP_S3_SECRET_ACCESS_KEY = S3_SECRET;
      try {
        await h.service.start(actor);
        await waitForIdle(h.service);
      } finally {
        if (saved === undefined) delete process.env.BACKUP_S3_SECRET_ACCESS_KEY;
        else process.env.BACKUP_S3_SECRET_ACCESS_KEY = saved;
      }

      expect(h.runner.calls.length).toBeGreaterThan(0);
      for (const call of h.runner.calls) {
        // An undefined env would make the child inherit the backend's environment (the check fails for any command that does).
        expect(call.env).toBeDefined();
        expect(Object.keys(call.env)).not.toContain('BACKUP_S3_SECRET_ACCESS_KEY');
        expect(JSON.stringify(call.env)).not.toContain(S3_SECRET);
      }
    });
  });

  describe('uploads directory (#2106, #2111)', () => {
    it('archives an empty uploads set, with a logged warning, when the directory is missing and no logo refers to it', async () => {
      h = await makeReadyHarness({ dataSource: fakeDataSource([{ logoUrl: null }], [{ logoUrl: null }]) });
      fs.rmSync(h.uploadsDir, { recursive: true, force: true });
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);

      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(h.service.getStatus().lastAttempt).toMatchObject({ result: 'succeeded' });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('uploads directory does not exist'));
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
        arrange: () => {
          h.postgresClient.check.mockResolvedValue({ state: 'mismatch', clientMajor: 18, serverMajor: 19 });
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
            fs.writeFileSync(spec.stdoutPath!, 'CREATE ROLE someone_else;\n', { mode: 0o600 });
            return { stdout: '' };
          });
        },
      },
      {
        name: 'an encryption failure',
        step: 'encrypt',
        arrange: (x) => x.runner.fail('age', 1),
      },
      {
        name: 'a checksum mismatch on read-back',
        step: 'read-back',
        arrange: (x) => {
          x.client.corruptReads = true;
        },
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
        arrange: (x) => fs.rmSync(x.uploadsDir, { recursive: true, force: true }),
      },
      {
        name: 'a manifest that disappears before it is confirmed',
        step: 'publish',
        arrange: (x) => {
          x.client.hook = (operation, key) => {
            if (operation === 'head' && key.endsWith('manifest.json') && x.client.putOrder.includes(key)) {
              x.client.objects.delete(key);
            }
          };
        },
      },
      {
        name: 'an upload failure',
        step: 'upload',
        arrange: (x) => {
          x.client.hook = (operation, key) => {
            if (operation === 'put' && key.endsWith('backup.tar.age')) throw new Error('network reset');
          };
        },
      },
      {
        name: 'an interrupted publish after the archive is uploaded',
        step: 'manifest',
        arrange: (x) => {
          x.client.hook = (operation, key) => {
            if (operation === 'put' && key.endsWith('manifest.json')) throw new Error('connection dropped');
          };
        },
      },
    ];

    it.each(failures)('$name fails at $step, publishes no manifest, and lists nothing', async ({ step, arrange }) => {
      arrange(h);
      await h.service.start(actor);
      await waitForIdle(h.service);

      const attempt = h.service.getStatus().lastAttempt;
      expect(attempt).toMatchObject({ result: 'failed', failedStep: step });
      expect([...h.client.objects.keys()].some((key) => key.endsWith('manifest.json'))).toBe(false);

      const listing = await h.service.listBackups();
      expect(listing).toMatchObject({ state: 'ok', backups: [], malformed: [] });

      const localEntries = fs.existsSync(h.localCopyDir)
        ? fs.readdirSync(h.localCopyDir).filter((entry) => entry !== '.tmp')
        : [];
      expect(localEntries).toEqual([]);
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
      expect(h.service.getStatus().lastAttempt).toMatchObject({ result: 'failed', failedStep: 'snapshot' });
      expect(h.runner.calls.some((call) => call.command === 'pg_dump')).toBe(false);
      expect(h.client.objects.size).toBe(0);
    });

    it('reports the failing step and a fixed, sanitised error without secrets', async () => {
      h.runner.fail('pg_dump', 1);
      await h.service.start(actor);
      await waitForIdle(h.service);
      const status = h.service.getStatus();
      expect(status.lastAttempt?.error).toBe('pg_dump failed');
      expect(JSON.stringify(status)).not.toContain(DB_PASSWORD);
      expect(JSON.stringify(status)).not.toContain(S3_SECRET);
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
      expect(h.service.getStatus().lastAttempt).toMatchObject({ result: 'failed', failedStep: 'dump' });
      expect(h.service.getStatus().running).toBeNull();
    });

    it('aborts an in-flight storage request at the timeout, then releases the lock', async () => {
      h = await makeReadyHarness({ timeoutMs: 400 });
      h.client.hook = (operation, key) => {
        if (operation === 'put' && key.endsWith('backup.tar.age')) return new Promise(() => undefined);
      };
      await h.service.start(actor);
      await waitForIdle(h.service, 3000);
      expect(h.service.getStatus().lastAttempt).toMatchObject({ result: 'failed', failedStep: 'upload' });
      expect(h.service.getStatus().running).toBeNull();
      expect([...h.client.objects.keys()]).toEqual([]);
    });

    it('withdraws a manifest that commits after the attempt was aborted, and reports the attempt failed (#2106)', async () => {
      h = await makeReadyHarness({ timeoutMs: 300 });
      let landed = false;
      h.client.hook = (operation, key) => {
        if (operation === 'put' && key.endsWith('manifest.json') && !landed) {
          landed = true;
          // The server commits the request although the client has stopped waiting for it.
          h.client.objects.set(key, Buffer.from('{}'));
          return new Promise(() => undefined);
        }
      };
      await h.service.start(actor);
      await waitForIdle(h.service, 5000);

      expect(landed).toBe(true);
      expect(h.service.getStatus().lastAttempt).toMatchObject({ result: 'failed', failedStep: 'manifest' });
      expect(h.service.getStatus().running).toBeNull();
      expect([...h.client.objects.keys()].some((key) => key.endsWith('manifest.json'))).toBe(false);
      expect(h.client.deleteOrder).toContain(manifestKeyFor(h.service.getStatus().lastAttempt!.recoveryPoint));
      expect(await h.service.listBackups()).toMatchObject({ state: 'ok', backups: [] });
    });

    it('reports the attempt failed at manifest when a withdrawn manifest cannot be confirmed gone (#2106)', async () => {
      h = await makeReadyHarness({ timeoutMs: 300 });
      h.client.hook = (operation, key) => {
        if (operation === 'put' && key.endsWith('manifest.json')) {
          h.client.objects.set(key, Buffer.from('{}'));
          return new Promise(() => undefined);
        }
        if (operation === 'delete' && key.endsWith('manifest.json')) throw new Error('storage refused the delete');
      };
      await h.service.start(actor);
      await waitForIdle(h.service, 5000);

      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'manifest',
        error: 'The manifest of this failed Backup could not be confirmed removed',
      });
      // The status tells the operator, but the module does not pretend the manifest is gone.
      expect([...h.client.objects.keys()].some((key) => key.endsWith('manifest.json'))).toBe(true);
    });

    it('bounds the lock by the whole budget: a hung retention pass is cut off by the same deadline (#2106)', async () => {
      h = await makeReadyHarness({ timeoutMs: 400 });
      h.client.hook = (operation) => {
        if (operation === 'list') return new Promise(() => undefined);
      };
      const started = Date.now();
      await h.service.start(actor);
      await waitForIdle(h.service, 5000);
      const held = Date.now() - started;

      expect(held).toBeLessThan(400 + 150);
      expect(h.service.getStatus().lastAttempt).toMatchObject({ result: 'succeeded' });
      expect(h.service.getStatus().lastRetention).toMatchObject({ result: 'failed', failedStep: 'list' });
      expect(h.service.getStatus().running).toBeNull();
    });

    it('releases the lock when a database call hangs past the deadline, and reports the attempt failed (#2106)', async () => {
      const hang = new Promise<never>(() => undefined);
      const dataSource = {
        createQueryRunner: () => ({
          isTransactionActive: false,
          connect: async () => undefined,
          startTransaction: async () => undefined,
          query: () => hang,
          commitTransaction: async () => undefined,
          rollbackTransaction: async () => undefined,
          release: async () => undefined,
          manager: { find: async () => [] },
        }),
      };
      h = await makeReadyHarness({ dataSource, timeoutMs: 300 });
      const started = Date.now();
      await h.service.start(actor);
      await waitForIdle(h.service, 5000);

      expect(Date.now() - started).toBeLessThan(900);
      expect(h.service.getStatus().lastAttempt).toMatchObject({ result: 'failed', failedStep: 'snapshot' });
      expect(h.service.getStatus().running).toBeNull();
      expect(h.runner.calls.some((call) => call.command === 'pg_dump')).toBe(false);
    });

    it('shows an unconfirmed withdrawal as a warning, logs it, and sends no ping for that attempt (decision B)', async () => {
      h = await makeReadyHarness({ timeoutMs: 300 });
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      h.client.hook = (operation, key) => {
        if (operation === 'put' && key.endsWith('manifest.json')) {
          h.client.objects.set(key, Buffer.from('{}'));
          return new Promise(() => undefined);
        }
        if (operation === 'delete' && key.endsWith('manifest.json')) throw new Error('storage refused the delete');
      };
      await h.service.start(actor);
      await waitForIdle(h.service, 5000);

      const recoveryPoint = h.service.getStatus().lastAttempt!.recoveryPoint;
      expect(h.service.getStatus().withdrawalWarning).toContain(recoveryPoint);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('could not be confirmed removed'));
      expect(h.pings).not.toHaveBeenCalled();
    });

    it('stops a heartbeat that never answers at the deadline, so it cannot hold the lock (#2106)', async () => {
      h = await makeReadyHarness({
        timeoutMs: 400,
        heartbeatTimeoutMs: 60_000,
        // Like fetch, the pinger stops when its signal aborts; it never answers on its own.
        pingHeartbeat: (_url, signal) =>
          new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
      });
      const started = Date.now();
      await h.service.start(actor);
      await waitForIdle(h.service, 5000);

      expect(Date.now() - started).toBeLessThan(900);
      expect(h.service.getStatus().lastAttempt).toMatchObject({ result: 'succeeded' });
      expect(h.service.getStatus().running).toBeNull();
    });

    it('destroys a database connection that is still busy at the deadline, to confirm the stop (decision E)', async () => {
      const hang = new Promise<never>(() => undefined);
      const destroyed: unknown[] = [];
      const dataSource = {
        createQueryRunner: () => ({
          isTransactionActive: false,
          connect: async () => undefined,
          startTransaction: async () => undefined,
          query: () => hang,
          commitTransaction: async () => undefined,
          rollbackTransaction: async () => undefined,
          release: async () => undefined,
          releasePostgresConnection: async (error: unknown) => {
            destroyed.push(error);
          },
          manager: { find: async () => [] },
        }),
      };
      h = await makeReadyHarness({ dataSource, timeoutMs: 400 });
      await h.service.start(actor);
      await waitForIdle(h.service, 5000);

      expect(destroyed).toHaveLength(1);
      expect(destroyed[0]).toBeInstanceOf(Error);
      expect(h.service.getStatus().lastAttempt).toMatchObject({ result: 'failed', failedStep: 'snapshot' });
    });

    it('logs an alarm, and still releases the lock, when destroying a hung connection also hangs (decision E)', async () => {
      const hang = new Promise<never>(() => undefined);
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      let queried = false;
      const dataSource = {
        createQueryRunner: () => ({
          isTransactionActive: false,
          connect: async () => undefined,
          startTransaction: async () => undefined,
          query: () => {
            queried = true;
            return hang;
          },
          commitTransaction: async () => undefined,
          rollbackTransaction: async () => undefined,
          release: async () => undefined,
          releasePostgresConnection: () => new Promise<void>(() => undefined),
          manager: { find: async () => [] },
        }),
      };
      h = await makeReadyHarness({ dataSource, timeoutMs: 400 });
      // Only setTimeout is faked, so the real file-system work of the attempt still completes.
      jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
      try {
        await h.service.start(actor);
        while (!queried) await new Promise((resolve) => setImmediate(resolve));
        // Past the deadline, then past the 60-second bound on the destroy.
        await jest.advanceTimersByTimeAsync(400);
        await jest.advanceTimersByTimeAsync(60_000);
        for (let step = 0; step < 200 && h.service.getStatus().running; step += 1) {
          await jest.advanceTimersByTimeAsync(1000);
        }
      } finally {
        jest.useRealTimers();
      }

      expect(h.service.getStatus().lastAttempt).toMatchObject({ result: 'failed', failedStep: 'snapshot' });
      expect(error).toHaveBeenCalledWith(expect.stringContaining('could not be confirmed closed'));
      expect(h.service.getStatus().running).toBeNull();
    });

    it('uses the 20-minute hard timeout', () => {
      expect(BACKUP_TIMEOUT_MS).toBe(20 * 60 * 1000);
    });

    it('states the enforced timeout in its message, derived from the same constant', () => {
      expect(new BackupTimeoutError().message).toBe('Timed out after 20 minutes');
      expect(new BackupTimeoutError().message).toBe(`Timed out after ${BACKUP_TIMEOUT_MS / 60_000} minutes`);
    });
  });

  describe('restart, startup cleanup and status', () => {
    it('reads "no attempt since restart" for a new service instance', () => {
      const status = h.service.getStatus();
      expect(status.noAttemptSinceRestart).toBe(true);
      expect(status.lastAttempt).toBeNull();
    });

    it('clears only .tmp at startup and keeps completed Backups', async () => {
      const tmp = path.join(h.localCopyDir, '.tmp', 'stale-attempt');
      const completed = path.join(h.localCopyDir, '20260101T000000000Z');
      fs.mkdirSync(tmp, { recursive: true });
      fs.writeFileSync(path.join(tmp, 'erp_db.dump'), 'plaintext');
      fs.mkdirSync(completed, { recursive: true });
      fs.writeFileSync(path.join(completed, 'backup.tar.age'), 'ciphertext');

      await h.service.prepareStartup();

      expect(fs.existsSync(path.join(h.localCopyDir, '.tmp'))).toBe(false);
      expect(fs.readFileSync(path.join(completed, 'backup.tar.age'), 'utf8')).toBe('ciphertext');
      expect(h.service.getStatus().startup).toBe('ready');
    });

    // A read-only directory makes removal fail for a non-root user.
    const notRoot = process.getuid?.() !== 0;
    (notRoot ? it : it.skip)('does not start Backups when startup cleanup fails', async () => {
      const locked = path.join(h.localCopyDir, '.tmp', 'locked');
      fs.mkdirSync(locked, { recursive: true });
      fs.writeFileSync(path.join(locked, 'erp_db.dump'), 'plaintext');
      fs.chmodSync(locked, 0o500);
      try {
        await h.service.prepareStartup();
        expect(h.service.getStatus().startup).toBe('failed');
        await expect(h.service.start(actor)).rejects.toBeInstanceOf(ServiceUnavailableException);
      } finally {
        fs.chmodSync(locked, 0o700);
      }
    });

    // Root can write to any directory, so the unwritable case needs a non-root user.
    (process.getuid?.() !== 0 ? it : it.skip)('fails startup visibly when the Local copy directory is not writable, and never falls back (decision F)', async () => {
      fs.mkdirSync(h.localCopyDir, { recursive: true });
      fs.mkdirSync(path.join(h.localCopyDir, '.tmp'));
      fs.chmodSync(h.localCopyDir, 0o500);
      try {
        await h.service.prepareStartup();
        expect(h.service.getStatus()).toMatchObject({ startup: 'failed' });
        await expect(h.service.start(actor)).rejects.toBeInstanceOf(ServiceUnavailableException);
      } finally {
        fs.chmodSync(h.localCopyDir, 0o700);
      }
    });

    it('refuses a .tmp that is a symlink to a directory outside the Local copy, and leaves that directory alone (#2106)', async () => {
      const outside = path.join(h.root, 'outside');
      fs.mkdirSync(outside, { recursive: true });
      fs.writeFileSync(path.join(outside, 'keep.txt'), 'not ours');
      fs.mkdirSync(h.localCopyDir, { recursive: true });
      fs.symlinkSync(outside, path.join(h.localCopyDir, '.tmp'), 'dir');

      await h.service.prepareStartup();

      expect(h.service.getStatus()).toMatchObject({ startup: 'failed' });
      expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('not ours');
    });

    it('removes a symlink inside .tmp without following it, so a completed Backup it points at survives (#2106)', async () => {
      const completed = path.join(h.localCopyDir, '20260101T000000000Z');
      fs.mkdirSync(completed, { recursive: true });
      fs.writeFileSync(path.join(completed, 'backup.tar.age'), 'ciphertext');
      fs.mkdirSync(path.join(h.localCopyDir, '.tmp'), { recursive: true });
      fs.symlinkSync(completed, path.join(h.localCopyDir, '.tmp', 'link'), 'dir');

      await h.service.prepareStartup();

      expect(h.service.getStatus().startup).toBe('ready');
      expect(fs.existsSync(path.join(h.localCopyDir, '.tmp'))).toBe(false);
      expect(fs.readFileSync(path.join(completed, 'backup.tar.age'), 'utf8')).toBe('ciphertext');
    });
  });

  describe('listing', () => {
    it('reports each listed Backup its manifest check results, with decryption not verified (story 38)', async () => {
      await seedBackup('20260101T000000000Z');
      const listing = await h.service.listBackups();
      expect(listing.state).toBe('ok');
      if (listing.state !== 'ok') return;
      expect(listing.backups[0].checks).toEqual({
        uploadsReferences: 'passed',
        dumpReadable: 'passed',
        applicationRoleInGlobals: 'passed',
        decryption: 'not verified',
      });
    });

    it('excludes prefixes without a manifest and reports malformed manifests separately', async () => {
      await seedBackup('20260101T000000000Z');
      h.client.objects.set(archiveKeyFor('20260102T000000000Z'), Buffer.from('orphan archive'));
      h.client.objects.set(manifestKeyFor('20260103T000000000Z'), Buffer.from('{not json'));
      h.client.objects.set(manifestKeyFor('20260104T000000000Z'), Buffer.from(JSON.stringify(buildManifest({
        recoveryPoint: '20260104T000000000Z',
        release: '1.2.3',
        serverMajor: 19,
        clientMajor: 19,
        archiveSize: 1,
        archiveSha256: 'a'.repeat(64),
        ageRecipient: AGE_RECIPIENT,
      }))));

      const listing = await h.service.listBackups();
      expect(listing.state).toBe('ok');
      if (listing.state !== 'ok') return;
      expect(listing.backups.map((b) => b.recoveryPoint)).toEqual(['20260101T000000000Z']);
      expect(listing.malformed).toEqual([
        { recoveryPoint: '20260104T000000000Z', reason: 'backup.tar.age is missing' },
        { recoveryPoint: '20260103T000000000Z', reason: 'manifest is not valid JSON' },
      ]);
    });

    it('paginates through every page of the bucket', async () => {
      h.client.pageSize = 2;
      await seedBackup('20260101T000000000Z');
      await seedBackup('20260102T000000000Z');
      await seedBackup('20260103T000000000Z');
      const listing = await h.service.listBackups();
      expect(listing.state === 'ok' && listing.backups.map((b) => b.recoveryPoint)).toEqual([
        '20260103T000000000Z',
        '20260102T000000000Z',
        '20260101T000000000Z',
      ]);
    });

    it('reports unreachable storage as unavailable, never as an empty list', async () => {
      h.client.hook = (operation) => {
        if (operation === 'list') throw new Error('connect ECONNREFUSED 10.0.0.5:9000');
      };
      const listing = await h.service.listBackups();
      expect(listing).toMatchObject({ state: 'unavailable', reason: 'Backup storage is unavailable' });
      expect(JSON.stringify(listing)).not.toContain('10.0.0.5');
    });

    it('status polling never lists the bucket', async () => {
      const listSpy = jest.fn();
      h.client.hook = (operation) => {
        if (operation === 'list') listSpy();
      };
      h.service.getStatus();
      h.service.getStatus();
      expect(listSpy).not.toHaveBeenCalled();
    });
  });


  describe('retention (#2114)', () => {
    it('runs retention after the Backup, while the lock is still held, and records the result', async () => {
      let releaseList!: () => void;
      const listGate = new Promise<void>((resolve) => {
        releaseList = resolve;
      });
      h.client.hook = async (operation) => {
        if (operation === 'list') await listGate;
      };

      await h.service.start(actor);
      await waitFor(() => h.service.getStatus().lastAttempt !== null);
      // The attempt has finished and retention is waiting on storage: the lock must still be held.
      expect(h.service.getStatus().running).not.toBeNull();
      expect(h.service.getStatus().lastRetention).toBeNull();
      await expect(h.service.start(actor)).rejects.toBeInstanceOf(ConflictException);

      releaseList();
      await waitForIdle(h.service);
      expect(h.service.getStatus().lastAttempt?.result).toBe('succeeded');
      expect(h.service.getStatus().lastRetention).toMatchObject({ result: 'succeeded', expiredBackups: 0 });
    });

    it('keeps the Backup it just published, which is the newest Verified Backup', async () => {
      await h.service.start(actor);
      await waitForIdle(h.service);
      const listing = await h.service.listBackups();
      expect(listing.state === 'ok' && listing.backups).toHaveLength(1);
    });

    it('records a retention failure separately and never changes the Backup result', async () => {
      h.client.hook = (operation) => {
        if (operation === 'list') throw new Error('connect ECONNREFUSED 10.0.0.5:9000');
      };

      await h.service.start(actor);
      await waitForIdle(h.service);

      const status = h.service.getStatus();
      expect(status.lastAttempt).toMatchObject({ result: 'succeeded', failedStep: null });
      expect(status.lastRetention).toMatchObject({ result: 'failed', failedStep: 'list', message: 'Backup storage is unavailable' });
      expect(JSON.stringify(status)).not.toContain('10.0.0.5');
    });

    it('still runs retention after a failed Backup, so abandoned archives are cleaned up', async () => {
      h.runner.fail('pg_dump', 1);
      await h.service.start(actor);
      await waitForIdle(h.service);
      expect(h.service.getStatus().lastAttempt).toMatchObject({ result: 'failed', failedStep: 'dump' });
      expect(h.service.getStatus().lastRetention).toMatchObject({ result: 'succeeded' });
    });

    it('holds retention in a recovery environment: no storage calls for it, and the hold is recorded', async () => {
      h = await makeReadyHarness({ recovery: loadRecoveryHold({ BACKUP_RECOVERY_ENVIRONMENT: 'true' }) });
      let storageCalls = 0;
      h.client.hook = () => {
        storageCalls += 1;
      };

      // A manual start is refused in this environment (#2113), so the retention guard is exercised directly.
      // Retention deletes, so it refuses on its own account rather than relying on how it was reached.
      await (h.service as unknown as { runRetention(): Promise<void> }).runRetention();

      expect(h.service.getStatus().lastRetention).toMatchObject({ result: 'skipped' });
      expect(h.service.getStatus().lastRetention?.message).toContain('recovery environment');
      expect(storageCalls).toBe(0);
    });

    it('runs retention once the recovery hold is released by the operator', async () => {
      const hold = loadRecoveryHold({ BACKUP_RECOVERY_ENVIRONMENT: 'true', BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION: 'true' });
      h = await makeReadyHarness({ recovery: hold });

      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(h.service.getStatus().lastRetention).toMatchObject({ result: 'succeeded' });
    });

    it('skips retention entirely under invalid settings and records the skip', async () => {
      h = await makeReadyHarness({
        stored: {
          state: 'invalid',
          errors: [{ field: 'retentionDailyCount', message: 'Daily count must be a whole number' }],
          values: {},
        } as any,
      });
      let listCalls = 0;
      h.client.hook = (operation) => {
        if (operation === 'list' || operation === 'delete') listCalls += 1;
      };

      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(h.service.getStatus().lastAttempt?.result).toBe('succeeded');
      expect(h.service.getStatus().lastRetention).toMatchObject({ result: 'skipped' });
      // The only storage calls are the Backup's own; retention made none.
      expect(listCalls).toBe(0);
    });
  });
});
