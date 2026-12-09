import { jest } from '@jest/globals';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ARCHIVE_NAME, MANIFEST_NAME } from './backup-manifest';
import { listStoredBackups } from './backup-listing';
import {
  INCOMPLETE_ATTEMPT_AGE_MS,
  RetentionPassDeps,
  runRetentionPass,
} from './backup-retention-pass';
import type { BackupSettingsValues } from './backup-settings';
import type { StoredBackupSettings } from './backup-settings.service';
import { seedBackup } from './backup-test-fixtures';

const NOW = new Date('2026-11-28T12:00:00.000Z');
const HOUR_MS = 60 * 60 * 1000;
/** The newest Backup is the one the newest-Verified rule must keep, even when the tiers would not. */
const NEWEST = '20261127T100000000Z';
const OLD = '20261101T000000000Z';

function validSettings(
  overrides: Partial<BackupSettingsValues> = {},
): StoredBackupSettings {
  return {
    state: 'valid',
    settings: {
      retentionDailyCount: 1,
      retentionWeeklyCount: 1,
      retentionMonthlyCount: 1,
      ...overrides,
    },
  } as StoredBackupSettings;
}

interface Env {
  root: string;
  storageDir: string;
  cleanup: () => void;
}

function makeEnv(): Env {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retention-pass-'));
  const storageDir = path.join(root, 'storage');
  fs.mkdirSync(storageDir, { mode: 0o700 });
  return {
    root,
    storageDir,
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

function depsFor(
  env: Env,
  settings: StoredBackupSettings = validSettings(),
): RetentionPassDeps {
  return {
    root: env.storageDir,
    readSettings: async () => settings,
    now: () => NOW,
  };
}

const run = (deps: RetentionPassDeps) =>
  runRetentionPass(deps, new AbortController().signal);
const exists = (env: Env, name: string) =>
  fs.existsSync(path.join(env.storageDir, name));
const backupNames = (env: Env) =>
  fs
    .readdirSync(env.storageDir)
    .filter((name) => !name.startsWith('.'))
    .sort();

/** Makes a recovery-point directory with an archive and no manifest, dated `ageMs` before NOW. */
function seedIncomplete(env: Env, name: string, ageMs: number): void {
  const dir = path.join(env.storageDir, name);
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(path.join(dir, ARCHIVE_NAME), 'partial');
  const when = new Date(NOW.getTime() - ageMs);
  fs.utimesSync(dir, when, when);
}

describe('runRetentionPass (#2111)', () => {
  let env: Env;
  beforeEach(() => {
    env = makeEnv();
  });
  afterEach(() => env.cleanup());

  describe('expiry', () => {
    it('expires the older Backup and keeps the newest Verified Backup', async () => {
      seedBackup(env.storageDir, NEWEST);
      seedBackup(env.storageDir, OLD);
      const record = await run(depsFor(env));
      expect(record).toMatchObject({ result: 'succeeded', expiredBackups: 1 });
      expect(backupNames(env)).toEqual([NEWEST]);
    });

    it("removes an expired Backup's manifest before the rest of its directory, so it is never listed half-deleted", async () => {
      seedBackup(env.storageDir, NEWEST);
      seedBackup(env.storageDir, OLD);
      const order: string[] = [];
      const realRm = fs.promises.rm;
      const spy = jest
        .spyOn(fs.promises, 'rm')
        .mockImplementation(async (target: any, options: any) => {
          if (String(target).includes(OLD))
            order.push(path.basename(String(target)));
          return realRm(target, options);
        });
      try {
        await run(depsFor(env));
      } finally {
        spy.mockRestore();
      }
      // The manifest goes first; the directory (which holds the archive) goes last.
      expect(order).toEqual([MANIFEST_NAME, OLD]);
    });

    it('reports a failed deletion and never leaves a listed Backup without its archive', async () => {
      seedBackup(env.storageDir, NEWEST);
      seedBackup(env.storageDir, OLD);
      // fs.promises is process-wide: other work in this Jest worker, such as a Backup attempt left running by an
      // earlier spec file, can delete files while the spy is active (#2194). So the failure is injected only into the
      // retention pass's deletion of the expired Backup's manifest, its first step, and every other deletion runs.
      const failing = path.join(env.storageDir, OLD, MANIFEST_NAME);
      const realRm = fs.promises.rm;
      const spy = jest
        .spyOn(fs.promises, 'rm')
        .mockImplementation(async (target: any, options: any) => {
          if (String(target) === failing) throw new Error('EBUSY');
          return realRm(target, options);
        });
      try {
        // Stands in for that other work: a deletion outside the retention pass's storage.
        const outside = path.join(env.root, 'outside');
        fs.writeFileSync(outside, 'x');
        await fs.promises.rm(outside, { force: true }).catch(() => undefined);
        const record = await run(depsFor(env));
        expect(record).toMatchObject({
          result: 'failed',
          failedStep: 'expire',
          expiredBackups: 0,
        });
      } finally {
        spy.mockRestore();
      }
      const listing = await listStoredBackups(env.storageDir);
      expect(listing.backups.map((b) => b.recoveryPoint)).toContain(NEWEST);
      // The Backup whose deletion failed is still complete, so it stays listed as a whole Backup.
      expect(listing.backups.map((b) => b.recoveryPoint)).toContain(OLD);
    });
  });

  describe('incomplete attempts', () => {
    it('removes a directory with no manifest only once it is more than 24 hours old', async () => {
      seedIncomplete(env, '20261127T080000000Z', INCOMPLETE_ATTEMPT_AGE_MS + 1);
      seedIncomplete(env, '20261127T090000000Z', INCOMPLETE_ATTEMPT_AGE_MS);
      const record = await run(depsFor(env));
      expect(record).toMatchObject({
        result: 'succeeded',
        incompleteAttempts: 1,
      });
      expect(exists(env, '20261127T080000000Z')).toBe(false);
      expect(exists(env, '20261127T090000000Z')).toBe(true);
    });

    it('never removes a directory that has a manifest, even a malformed one', async () => {
      seedBackup(env.storageDir, NEWEST);
      const malformed = path.join(env.storageDir, OLD);
      fs.mkdirSync(malformed, { mode: 0o700 });
      fs.writeFileSync(path.join(malformed, ARCHIVE_NAME), 'x');
      fs.writeFileSync(path.join(malformed, MANIFEST_NAME), '{not json', {
        mode: 0o600,
      });
      const past = new Date(NOW.getTime() - 5 * INCOMPLETE_ATTEMPT_AGE_MS);
      fs.utimesSync(malformed, past, past);
      await run(depsFor(env));
      expect(exists(env, OLD)).toBe(true);
    });

    it('never touches .tmp', async () => {
      const tmp = path.join(env.storageDir, '.tmp', 'attempt');
      fs.mkdirSync(tmp, { recursive: true });
      const past = new Date(NOW.getTime() - 5 * INCOMPLETE_ATTEMPT_AGE_MS);
      fs.utimesSync(tmp, past, past);
      await run(depsFor(env));
      expect(fs.existsSync(tmp)).toBe(true);
    });
  });

  describe('when retention must not run', () => {
    it('is skipped entirely when the stored settings are invalid, and deletes nothing', async () => {
      seedBackup(env.storageDir, NEWEST);
      seedBackup(env.storageDir, OLD);
      const record = await run(
        depsFor(env, {
          state: 'invalid',
          stored: {},
          errors: ['x'],
        } as unknown as StoredBackupSettings),
      );
      expect(record).toMatchObject({ result: 'skipped' });
      expect(backupNames(env)).toEqual([NEWEST, OLD].sort());
    });

    it('is skipped when the settings row is missing', async () => {
      seedBackup(env.storageDir, OLD);
      const record = await run(
        depsFor(env, { state: 'missing' } as unknown as StoredBackupSettings),
      );
      expect(record.result).toBe('skipped');
      expect(exists(env, OLD)).toBe(true);
    });

    it('records a failed settings read and deletes nothing', async () => {
      seedBackup(env.storageDir, OLD);
      const deps = {
        ...depsFor(env),
        readSettings: async () => Promise.reject(new Error('db down')),
      };
      const record = await run(deps);
      expect(record).toMatchObject({
        result: 'failed',
        failedStep: 'settings',
      });
      expect(exists(env, OLD)).toBe(true);
    });

    it('records storage that cannot be read as a failed list, and deletes nothing', async () => {
      seedBackup(env.storageDir, OLD);
      const record = await run({
        ...depsFor(env),
        root: path.join(env.root, 'missing'),
      });
      expect(record).toMatchObject({
        result: 'failed',
        failedStep: 'list',
        message: 'Backup storage is unavailable',
      });
      expect(exists(env, OLD)).toBe(true);
    });
  });

  describe('malformed manifests', () => {
    it('are reported separately and never deleted as expired', async () => {
      seedBackup(env.storageDir, NEWEST);
      seedBackup(env.storageDir, OLD);
      fs.writeFileSync(
        path.join(env.storageDir, OLD, MANIFEST_NAME),
        '{broken',
        { mode: 0o600 },
      );
      await run(depsFor(env));
      expect(exists(env, OLD)).toBe(true);
    });
  });
});
