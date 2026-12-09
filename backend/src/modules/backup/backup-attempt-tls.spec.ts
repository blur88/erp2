import * as fs from 'node:fs';
import * as path from 'node:path';
import { readDatabaseTlsPolicy } from '../../config/database-tls';
import {
  APP_ROLE,
  makeReadyHarness,
  waitForIdle,
} from './backup-test-fixtures';
import { ProcessSpec } from './backup-process-runner';
import { stagingRootFor } from './backup-storage';
import { loadRecoveryHold } from './backup.config';

/** Every file name under a directory, recursively. Used to show what Backup storage holds at a point in time. */
function filesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = `${dir}/${entry.name}`;
    return entry.isDirectory() ? filesUnder(full) : [entry.name];
  });
}
const PLAINTEXT_NAMES = [
  'erp_db.dump',
  'globals.sql',
  'uploads.tar',
  'backup.tar',
];

const actor = { kind: 'manual' as const, userId: 'admin-1', username: 'admin' };
const CA_PEM =
  '-----BEGIN CERTIFICATE-----\nTLS-TEST-CA\n-----END CERTIFICATE-----';
const PG_TOOLS = ['pg_dump', 'pg_dumpall', 'pg_restore'];

/** The scripted tool output a real run would produce, so the attempt can finish. */
function scriptedOutput(spec: ProcessSpec): string {
  if (spec.command === 'pg_dump') return 'SCRIPTED-DUMP';
  if (spec.command === 'pg_dumpall') return `CREATE ROLE ${APP_ROLE};\n`;
  return '';
}

describe('Backup attempt: database TLS for the PostgreSQL tools (#2106, #1159)', () => {
  it('gives every PostgreSQL tool the application TLS policy through private files, removed when the attempt ends', async () => {
    const tls = readDatabaseTlsPolicy(
      (name) => ({ DB_SSL: 'true', DB_SSL_CA: CA_PEM })[name],
    );
    const h = await makeReadyHarness({ tls });
    const seen: Array<{
      command: string;
      env: NodeJS.ProcessEnv;
      caFile: string;
      caContent: string;
      mode: number;
    }> = [];
    for (const command of PG_TOOLS) {
      h.runner.on(command, (spec) => {
        const caFile = spec.env.PGSSLROOTCERT as string;
        // Plaintext and TLS files are staged outside Backup storage, so none of them is under the storage root (#2106).
        const inStorage = filesUnder(h.storageDir);
        for (const name of [...PLAINTEXT_NAMES, 'server-ca.pem']) {
          expect(inStorage).not.toContain(name);
        }
        seen.push({
          command,
          env: spec.env,
          caFile,
          caContent: fs.readFileSync(caFile, 'utf8'),
          mode: fs.statSync(caFile).mode & 0o777,
        });
        if (spec.stdoutPath)
          fs.writeFileSync(spec.stdoutPath, scriptedOutput(spec), {
            mode: 0o600,
          });
        return { stdout: '' };
      });
    }

    try {
      await h.service.prepareStartup();
      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(h.service.getStatus().lastAttempt?.result).toBe('succeeded');
      expect(seen.map((call) => call.command)).toEqual(PG_TOOLS);
      for (const call of seen) {
        expect(call.env.PGSSLMODE).toBe('verify-full');
        expect(call.caContent).toBe(`${CA_PEM}\n`);
        expect(call.mode).toBe(0o600);
        // The CA file is in the private staging area, outside Backup storage and never under the uploads directory.
        expect(
          call.caFile.startsWith(
            `${stagingRootFor(h.storageDir, h.stagingParent)}/`,
          ),
        ).toBe(true);
        expect(call.caFile.startsWith(h.storageDir)).toBe(false);
      }
      // Removed with the attempt, so no key material is left in staging, Backup storage or .tmp.
      for (const call of seen) expect(fs.existsSync(call.caFile)).toBe(false);
      expect(filesUnder(stagingRootFor(h.storageDir, h.stagingParent))).toEqual(
        [],
      );
      expect(
        filesUnder(`${h.storageDir}/.tmp`).filter((name) =>
          PLAINTEXT_NAMES.includes(name),
        ),
      ).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  it('keeps TLS off for the tools when DB_SSL is not true, with no TLS files written', async () => {
    const h = await makeReadyHarness();
    try {
      await h.service.prepareStartup();
      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(h.service.getStatus().lastAttempt?.result).toBe('succeeded');
      const dump = h.runner.calls.find((call) => call.command === 'pg_dump');
      expect(dump?.env.PGSSLMODE).toBe('disable');
      expect(dump?.env).not.toHaveProperty('PGSSLROOTCERT');
    } finally {
      h.cleanup();
    }
  });

  it('removes plaintext left in staging by a crash at the next startup, even when Backup storage is unavailable', async () => {
    const h = await makeReadyHarness();
    try {
      const residue = `${stagingRootFor(h.storageDir, h.stagingParent)}/crashed-attempt`;
      fs.mkdirSync(residue, { recursive: true, mode: 0o700 });
      fs.writeFileSync(`${residue}/erp_db.dump`, 'PLAINTEXT-LEFT-BY-A-CRASH');
      fs.rmSync(h.storageDir, { recursive: true, force: true });

      await h.service.prepareStartup();

      expect(fs.existsSync(stagingRootFor(h.storageDir, h.stagingParent))).toBe(
        false,
      );
    } finally {
      h.cleanup();
    }
  });

  it('leaves no plaintext in staging or Backup storage when a dump fails', async () => {
    const h = await makeReadyHarness();
    h.runner.on('pg_dump', (spec) => {
      if (spec.stdoutPath)
        fs.writeFileSync(spec.stdoutPath, 'PARTIAL-DUMP', { mode: 0o600 });
      throw new Error('scripted dump failure');
    });
    try {
      await h.service.prepareStartup();
      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(h.service.getStatus().lastAttempt?.result).toBe('failed');
      expect(filesUnder(stagingRootFor(h.storageDir, h.stagingParent))).toEqual(
        [],
      );
      expect(
        filesUnder(h.storageDir).filter((name) =>
          PLAINTEXT_NAMES.includes(name),
        ),
      ).toEqual([]);
    } finally {
      h.cleanup();
    }
  });

  it('stages the client certificate and key outside Backup storage, mode 0600, and removes them with the attempt', async () => {
    const pem = (label: string) =>
      `-----BEGIN ${label}-----\nTLS-TEST-${label}\n-----END ${label}-----`;
    const env = {
      DB_SSL: 'true',
      DB_SSL_CA: CA_PEM,
      DB_SSL_CERT: pem('CERTIFICATE'),
      DB_SSL_KEY: pem('PRIVATE KEY'),
    };
    const tls = readDatabaseTlsPolicy(
      (name) => (env as Record<string, string>)[name],
    );
    const h = await makeReadyHarness({ tls });
    const seen: Array<{ cert: string; key: string }> = [];
    h.runner.on('pg_dump', (spec) => {
      const cert = spec.env.PGSSLCERT as string;
      const key = spec.env.PGSSLKEY as string;
      for (const file of [cert, key]) {
        expect(
          file.startsWith(`${stagingRootFor(h.storageDir, h.stagingParent)}/`),
        ).toBe(true);
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      }
      expect(fs.readFileSync(cert, 'utf8')).toBe(`${env.DB_SSL_CERT}\n`);
      expect(fs.readFileSync(key, 'utf8')).toBe(`${env.DB_SSL_KEY}\n`);
      expect(filesUnder(h.storageDir)).not.toContain('client-key.pem');
      seen.push({ cert, key });
      if (spec.stdoutPath)
        fs.writeFileSync(spec.stdoutPath, 'SCRIPTED-DUMP', { mode: 0o600 });
      return { stdout: '' };
    });
    try {
      await h.service.prepareStartup();
      await h.service.start(actor);
      await waitForIdle(h.service);

      expect(h.service.getStatus().lastAttempt?.result).toBe('succeeded');
      expect(seen).toHaveLength(1);
      for (const file of [seen[0].cert, seen[0].key])
        expect(fs.existsSync(file)).toBe(false);
      expect(filesUnder(stagingRootFor(h.storageDir, h.stagingParent))).toEqual(
        [],
      );
    } finally {
      h.cleanup();
    }
  });

  it('clears plaintext residue from staging at startup even while the environment is held', async () => {
    const h = await makeReadyHarness();
    try {
      const residue = `${stagingRootFor(h.storageDir, h.stagingParent)}/crashed-attempt`;
      fs.mkdirSync(residue, { recursive: true, mode: 0o700 });
      fs.writeFileSync(`${residue}/erp_db.dump`, 'PLAINTEXT-LEFT-BY-A-CRASH');
      h.options.recovery = loadRecoveryHold({
        BACKUP_RECOVERY_ENVIRONMENT: 'true',
      });

      await h.service.prepareStartup();

      expect(fs.existsSync(stagingRootFor(h.storageDir, h.stagingParent))).toBe(
        false,
      );
    } finally {
      h.cleanup();
    }
  });

  it('refuses a staging directory that another user could read, and writes no plaintext', async () => {
    const h = await makeReadyHarness();
    const base = stagingRootFor(h.storageDir, h.stagingParent);
    try {
      await h.service.prepareStartup();
      // Created after startup cleanup, which would otherwise remove it, and before the attempt that needs it.
      fs.mkdirSync(base, { recursive: true, mode: 0o755 });
      fs.chmodSync(base, 0o755);

      await h.service.start(actor);
      await waitForIdle(h.service);

      const attempt = h.service.getStatus().lastAttempt;
      expect(attempt?.result).toBe('failed');
      expect(attempt?.failedStep).toBe('prepare');
      expect(attempt?.error).toBe('Could not create the staging directory');
      expect(h.runner.calls.some((call) => call.command === 'pg_dump')).toBe(
        false,
      );
      expect(
        filesUnder(h.storageDir).filter((name) =>
          PLAINTEXT_NAMES.includes(name),
        ),
      ).toEqual([]);
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
      h.cleanup();
    }
  });

  it('refuses a shared staging ancestor that another user could write, and writes no plaintext', async () => {
    const h = await makeReadyHarness();
    const ancestor = path.dirname(
      stagingRootFor(h.storageDir, h.stagingParent),
    );
    try {
      await h.service.prepareStartup();
      // Created after startup cleanup and before the attempt. chmod follows, because umask can change the mode mkdir gives.
      fs.mkdirSync(ancestor, { recursive: true });
      fs.chmodSync(ancestor, 0o755);

      await h.service.start(actor);
      await waitForIdle(h.service);

      const attempt = h.service.getStatus().lastAttempt;
      expect(attempt?.result).toBe('failed');
      expect(attempt?.failedStep).toBe('prepare');
      expect(attempt?.error).toBe('Could not create the staging directory');
      expect(h.runner.calls.some((call) => call.command === 'pg_dump')).toBe(
        false,
      );
      expect(
        filesUnder(h.storageDir).filter((name) =>
          PLAINTEXT_NAMES.includes(name),
        ),
      ).toEqual([]);
    } finally {
      fs.rmSync(ancestor, { recursive: true, force: true });
      h.cleanup();
    }
  });
});
