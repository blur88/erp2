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
    it('is healthy when the newest released Backup is under 45 minutes old', async () => {
      h = await makeReadyHarness({ now: () => new Date('2026-11-28T10:50:00.000Z') });
      seedBackup(h.storageDir, '20261128T101500123Z');
      const listing = await h.service.listBackups();
      expect(listing.rpo).toMatchObject({ state: 'healthy', ageMinutes: 34, recoveryPoint: '20261128T101500123Z' });
    });

    it.each([
      ['2026-11-28T10:59:59.123Z', 'healthy', 44],
      ['2026-11-28T11:00:00.123Z', 'warning', 45],
      ['2026-11-28T11:14:59.123Z', 'warning', 59],
      ['2026-11-28T11:15:00.123Z', 'breach', 60],
    ])('at %s the state is %s with age %i minutes', async (now, state, ageMinutes) => {
      h = await makeReadyHarness({ now: () => new Date(now) });
      seedBackup(h.storageDir, '20261128T101500123Z');
      expect((await h.service.listBackups()).rpo).toMatchObject({ state, ageMinutes });
    });

    it('measures from the newest Verified Backup, not from an older one', async () => {
      h = await makeReadyHarness({ now: () => new Date('2026-11-28T11:00:00.000Z') });
      seedBackup(h.storageDir, '20261128T090000000Z');
      seedBackup(h.storageDir, '20261128T103000000Z');
      expect((await h.service.listBackups()).rpo).toMatchObject({ state: 'healthy', recoveryPoint: '20261128T103000000Z' });
    });

    it('does not count an unreleased Backup towards the RPO, but still lists it', async () => {
      h = await makeReadyHarness({ now: () => new Date('2026-11-28T11:00:00.000Z') });
      seedBackup(h.storageDir, '20261128T103000000Z', 'unreleased');
      seedBackup(h.storageDir, '20261128T090000000Z', '1.2.3');
      const listing = await h.service.listBackups();
      expect(listing.state === 'ok' && listing.backups.map((b) => b.recoveryPoint)).toEqual([
        '20261128T103000000Z',
        '20261128T090000000Z',
      ]);
      expect(listing.rpo).toMatchObject({ state: 'breach', recoveryPoint: '20261128T090000000Z' });
      expect(listing.state === 'ok' && listing.unreleasedCount).toBe(1);
    });

    it('has no Verified Backup, and so is unknown, when only unreleased Backups exist', async () => {
      h = await makeReadyHarness({ now: () => new Date('2026-11-28T11:00:00.000Z') });
      seedBackup(h.storageDir, '20261128T103000000Z', 'unreleased');
      expect((await h.service.listBackups()).rpo).toEqual({ state: 'unknown', ageMinutes: null, recoveryPoint: null });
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

    it('is unavailable when the deployment configuration is incomplete, and the listing says so', async () => {
      h = await makeReadyHarness();
      h.options.config = loadBackupConfig({});
      const listing = await h.service.listBackups();
      expect(listing.state).toBe('unavailable');
      expect(listing.storage).toEqual({ available: false, reason: 'Backup storage is not configured' });
    });
  });
});
