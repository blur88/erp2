import { jest } from '@jest/globals';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { makeReadyHarness, waitForIdle } from './backup-test-fixtures';
import { ARCHIVE_NAME, MANIFEST_NAME } from './backup-manifest';

/** Names of the Backup directories in storage, excluding `.tmp`. */
const backupDirs = (storageDir: string): string[] =>
  fs.readdirSync(storageDir).filter((name) => !name.startsWith('.'));

const actor = { kind: 'manual' as const, userId: 'admin-1', username: 'admin' };

/**
 * The Recovery point is the point in time a Backup's database snapshot represents, as recorded by its snapshot
 * request time (GLOSSARY.md). The snapshot is taken by the first statement of the transaction, after the version
 * check, so the attempt's start and the snapshot can differ by minutes. The Backup must be named by the snapshot
 * request time, and the attempt keeps its start time.
 */
describe('Recovery point is the snapshot moment, not the attempt start (#2106)', () => {
  it('names the Backup directory and manifest by the snapshot time, and keeps the start time for status', async () => {
    let clock = new Date('2026-11-28T10:00:00.000Z');
    const h = await makeReadyHarness({ now: () => clock });
    // The version check runs before the snapshot. Three minutes later the snapshot is requested.
    const versionCheck = h.postgresClient.check;
    h.postgresClient.check = jest.fn(async () => {
      clock = new Date('2026-11-28T10:03:00.500Z');
      return versionCheck();
    }) as typeof versionCheck;

    try {
      const accepted = await h.service.start(actor);
      await waitForIdle(h.service);

      const status = h.service.getStatus();
      expect(accepted.attemptId).toBe('20261128T100000000Z');
      expect(status.lastAttempt).toMatchObject({
        result: 'succeeded',
        recoveryPoint: '20261128T100300500Z',
        startedAt: '2026-11-28T10:00:00.000Z',
      });
      expect(status.lastAttempt?.endedAt).toBeTruthy();

      const rp = '20261128T100300500Z';
      expect(fs.existsSync(path.join(h.storageDir, rp, ARCHIVE_NAME))).toBe(
        true,
      );
      expect(fs.existsSync(path.join(h.storageDir, rp, MANIFEST_NAME))).toBe(
        true,
      );
      expect(
        fs.existsSync(path.join(h.storageDir, '20261128T100000000Z')),
      ).toBe(false);
      expect(
        JSON.parse(
          fs.readFileSync(path.join(h.storageDir, rp, MANIFEST_NAME), 'utf8'),
        ).recovery_point,
      ).toBe(rp);
    } finally {
      h.cleanup();
    }
  });

  // GLOSSARY.md: the Recovery point is the snapshot request time, which precedes acquisition of the snapshot. Here the
  // database acquires the snapshot two seconds after the request. The Recovery point must keep the request time, and
  // no statement may run in the transaction before the snapshot is acquired.
  it('takes the Recovery point before the snapshot is acquired, and runs no statement before it', async () => {
    let clock = new Date('2026-11-28T10:00:00.000Z');
    const statements: string[] = [];
    const dataSource = {
      createQueryRunner: () => ({
        connect: async () => undefined,
        startTransaction: async (level: string) => {
          statements.push(`BEGIN ${level}`);
        },
        query: async (sql: string) => {
          statements.push(sql);
          if (!sql.includes('pg_export_snapshot')) return [];
          clock = new Date('2026-11-28T10:00:02.000Z');
          return [{ id: '00000003-0000001B-1' }];
        },
        commitTransaction: async () => undefined,
        rollbackTransaction: async () => undefined,
        release: async () => undefined,
        manager: { find: async () => [] },
      }),
    } as any;
    const h = await makeReadyHarness({ now: () => clock, dataSource });
    try {
      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(statements).toEqual([
        'BEGIN REPEATABLE READ',
        'SELECT pg_export_snapshot() AS id',
      ]);
      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'succeeded',
        recoveryPoint: '20261128T100000000Z',
      });
    } finally {
      h.cleanup();
    }
  });

  it('records no Recovery point when the attempt fails before the snapshot, because no Backup is named', async () => {
    const h = await makeReadyHarness({ versionState: 'mismatch' });
    try {
      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'version-check',
        recoveryPoint: null,
      });
      expect(backupDirs(h.storageDir)).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  it('still names the failed attempt by its snapshot time when a step after the snapshot fails', async () => {
    let clock = new Date('2026-11-28T10:00:00.000Z');
    const h = await makeReadyHarness({ now: () => clock });
    h.runner.fail('pg_dump');
    const versionCheck = h.postgresClient.check;
    h.postgresClient.check = jest.fn(async () => {
      clock = new Date('2026-11-28T10:01:00.000Z');
      return versionCheck();
    }) as typeof versionCheck;
    try {
      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(h.service.getStatus().lastAttempt).toMatchObject({
        result: 'failed',
        failedStep: 'dump',
        recoveryPoint: '20261128T100100000Z',
        startedAt: '2026-11-28T10:00:00.000Z',
      });
      expect(backupDirs(h.storageDir)).toEqual([]);
    } finally {
      h.cleanup();
    }
  });
});
