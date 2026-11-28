import { jest } from '@jest/globals';
import { makeReadyHarness, waitForIdle } from './backup-test-fixtures';
import { archiveKeyFor, manifestKeyFor } from './backup-manifest';

const actor = { kind: 'manual' as const, userId: 'admin-1', username: 'admin' };

/**
 * The Recovery point is the moment whose data a Backup preserves (GLOSSARY.md). The snapshot is taken by the
 * first statement of the transaction, after the version check, so the attempt's start and the snapshot can
 * differ by minutes. The Backup must be named by the snapshot's time, and the attempt keeps its start time.
 */
describe('Recovery point is the snapshot moment, not the attempt start (#2106)', () => {
  it('names the storage prefix, Local copy and manifest by the snapshot time, and keeps the start time for status', async () => {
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
      expect(h.client.objects.has(archiveKeyFor(rp))).toBe(true);
      expect(h.client.objects.has(manifestKeyFor(rp))).toBe(true);
      expect(h.client.objects.has(manifestKeyFor('20261128T100000000Z'))).toBe(false);
      expect(JSON.parse(h.client.objects.get(manifestKeyFor(rp))!.toString('utf8')).recovery_point).toBe(rp);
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
      expect(h.client.objects.size).toBe(0);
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
      expect(h.client.objects.size).toBe(0);
    } finally {
      h.cleanup();
    }
  });
});
