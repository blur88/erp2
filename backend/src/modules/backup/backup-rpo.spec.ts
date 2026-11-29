import { jest } from '@jest/globals';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Harness, makeReadyHarness, seedBackup } from './backup-test-fixtures';
import { loadBackupConfig } from './backup.config';

describe('listBackups protection view (#2115)', () => {
  let h: Harness;
  afterEach(() => {
    h?.cleanup();
    jest.restoreAllMocks();
  });

  describe('RPO from the newest Verified Backup', () => {
    it('is recent when the newest released Backup is under 24 hours old', async () => {
      h = await makeReadyHarness({ now: () => new Date('2026-11-28T11:15:00.123Z') });
      seedBackup(h.storageDir, '20261128T101500123Z');
      const listing = await h.service.listBackups();
      expect(listing.rpo).toMatchObject({ state: 'recent', ageMinutes: 60, recoveryPoint: '20261128T101500123Z' });
    });

    it.each([
      ['2026-11-29T10:15:00.122Z', 'recent', 1439],
      ['2026-11-29T10:15:00.123Z', 'overdue', 1440],
      ['2026-11-30T10:15:00.123Z', 'overdue', 2880],
    ])('at %s the state is %s with age %i minutes', async (now, state, ageMinutes) => {
      h = await makeReadyHarness({ now: () => new Date(now) });
      seedBackup(h.storageDir, '20261128T101500123Z');
      expect((await h.service.listBackups()).rpo).toMatchObject({ state, ageMinutes });
    });

    it('measures from the newest Verified Backup, not from an older one', async () => {
      h = await makeReadyHarness({ now: () => new Date('2026-11-28T11:00:00.000Z') });
      seedBackup(h.storageDir, '20261128T090000000Z');
      seedBackup(h.storageDir, '20261128T103000000Z');
      expect((await h.service.listBackups()).rpo).toMatchObject({ state: 'recent', recoveryPoint: '20261128T103000000Z' });
    });

    it('does not count an unreleased Backup towards the RPO, but still lists it', async () => {
      h = await makeReadyHarness({ now: () => new Date('2026-11-29T11:00:00.000Z') });
      seedBackup(h.storageDir, '20261128T103000000Z', 'unreleased');
      seedBackup(h.storageDir, '20261128T090000000Z', '1.2.3');
      const listing = await h.service.listBackups();
      expect(listing.state === 'ok' && listing.backups.map((b) => b.recoveryPoint)).toEqual([
        '20261128T103000000Z',
        '20261128T090000000Z',
      ]);
      expect(listing.rpo).toMatchObject({ state: 'overdue', recoveryPoint: '20261128T090000000Z' });
      expect(listing.state === 'ok' && listing.unreleasedCount).toBe(1);
    });

    it('has no Verified Backup, so the state is none, when only unreleased Backups exist', async () => {
      h = await makeReadyHarness({ now: () => new Date('2026-11-28T11:00:00.000Z') });
      seedBackup(h.storageDir, '20261128T103000000Z', 'unreleased');
      expect((await h.service.listBackups()).rpo).toEqual({ state: 'none', ageMinutes: null, recoveryPoint: null });
    });

    it('is unknown when Backup storage cannot be read, and never empty-looking', async () => {
      h = await makeReadyHarness();
      fs.rmSync(h.storageDir, { recursive: true, force: true });
      const listing = await h.service.listBackups();
      expect(listing.state).toBe('unavailable');
      expect(listing.rpo).toEqual({ state: 'unknown', ageMinutes: null, recoveryPoint: null });
    });
  });

  describe('Backup storage availability', () => {
    it('is available for a writable directory', async () => {
      h = await makeReadyHarness();
      expect((await h.service.listBackups()).storage).toEqual({ available: true });
    });

    it('is unavailable when the directory is missing, and the listing says so', async () => {
      h = await makeReadyHarness();
      fs.rmSync(h.storageDir, { recursive: true, force: true });
      const listing = await h.service.listBackups();
      expect(listing.state).toBe('unavailable');
      expect(listing.storage).toEqual({ available: false, reason: 'Backup storage directory is missing' });
    });

    it('is unavailable when the path is a symlink, so Backups can never be redirected', async () => {
      h = await makeReadyHarness();
      const target = path.join(h.root, 'elsewhere');
      fs.mkdirSync(target);
      fs.rmSync(h.storageDir, { recursive: true, force: true });
      fs.symlinkSync(target, h.storageDir);
      expect((await h.service.listBackups()).storage).toEqual({ available: false, reason: 'Backup storage is not a directory' });
    });

    it('is unavailable when the path is a file, not a directory, and the listing says so', async () => {
      h = await makeReadyHarness();
      fs.rmSync(h.storageDir, { recursive: true, force: true });
      fs.writeFileSync(h.storageDir, 'not a directory', { mode: 0o600 });
      expect((await h.service.listBackups()).storage).toEqual({ available: false, reason: 'Backup storage is not a directory' });
    });

    it('is unavailable when the deployment configuration is incomplete, and the listing says so', async () => {
      h = await makeReadyHarness();
      h.options.config = loadBackupConfig({});
      const listing = await h.service.listBackups();
      expect(listing.state).toBe('unavailable');
      expect(listing.storage).toEqual({ available: false, reason: 'Backup storage is not configured' });
    });
  });

  describe('catch-up storage check and startup settling (#2112)', () => {
    it('reports a complete Backup at or after the occurrence, whatever its Release', async () => {
      h = await makeReadyHarness();
      seedBackup(h.storageDir, '20261128T020000000Z', 'unreleased');
      await expect(h.service.hasCompleteBackupSince(new Date('2026-11-28T02:00:00.000Z'))).resolves.toBe(true);
    });

    it('reports no complete Backup when every one is older than the occurrence', async () => {
      h = await makeReadyHarness();
      seedBackup(h.storageDir, '20261127T180000000Z');
      await expect(h.service.hasCompleteBackupSince(new Date('2026-11-28T18:00:00.000Z'))).resolves.toBe(false);
    });

    it('does not count a failed attempt: an archive without a manifest is not a complete Backup', async () => {
      h = await makeReadyHarness();
      // An interrupted publish leaves the archive in its Recovery point directory and no manifest (#2111).
      const dir = path.join(h.storageDir, '20261128T020000000Z');
      fs.mkdirSync(dir, { mode: 0o700 });
      fs.writeFileSync(path.join(dir, 'backup.tar.age'), 'interrupted publish', { mode: 0o600 });
      await expect(h.service.hasCompleteBackupSince(new Date('2026-11-28T02:00:00.000Z'))).resolves.toBe(false);
    });

    it('throws when Backup storage cannot be read, so an unreadable store is never taken as empty', async () => {
      h = await makeReadyHarness();
      fs.rmSync(h.storageDir, { recursive: true, force: true });
      await expect(h.service.hasCompleteBackupSince(new Date('2026-11-28T02:00:00.000Z'))).rejects.toThrow(
        'Backup storage directory is missing',
      );
    });

    it('settles startup cleanup once bootstrap has run, and not before', async () => {
      h = await makeReadyHarness();
      let settled = false;
      void h.service.whenStartupSettled().then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      await h.service.onApplicationBootstrap();
      await h.service.whenStartupSettled();
      expect(settled).toBe(true);
    });
  });
});
