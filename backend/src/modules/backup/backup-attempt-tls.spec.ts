import * as fs from 'node:fs';
import { readDatabaseTlsPolicy } from '../../config/database-tls';
import { APP_ROLE, makeReadyHarness, S3_SECRET, waitForIdle } from './backup-test-fixtures';
import { ProcessSpec } from './backup-process-runner';

const actor = { kind: 'manual' as const, userId: 'admin-1', username: 'admin' };
const CA_PEM = '-----BEGIN CERTIFICATE-----\nTLS-TEST-CA\n-----END CERTIFICATE-----';
const PG_TOOLS = ['pg_dump', 'pg_dumpall', 'pg_restore'];

/** The scripted tool output a real run would produce, so the attempt can finish. */
function scriptedOutput(spec: ProcessSpec): string {
  if (spec.command === 'pg_dump') return 'SCRIPTED-DUMP';
  if (spec.command === 'pg_dumpall') return `CREATE ROLE ${APP_ROLE};\n`;
  return '';
}

describe('Backup attempt: database TLS for the PostgreSQL tools (#2106, #1159)', () => {
  it('gives every PostgreSQL tool the application TLS policy through private files, removed when the attempt ends', async () => {
    const tls = readDatabaseTlsPolicy((name) => ({ DB_SSL: 'true', DB_SSL_CA: CA_PEM })[name]);
    const h = await makeReadyHarness({ tls });
    const seen: Array<{ command: string; env: NodeJS.ProcessEnv; caFile: string; caContent: string; mode: number }> = [];
    for (const command of PG_TOOLS) {
      h.runner.on(command, (spec) => {
        const caFile = spec.env.PGSSLROOTCERT as string;
        seen.push({
          command,
          env: spec.env,
          caFile,
          caContent: fs.readFileSync(caFile, 'utf8'),
          mode: fs.statSync(caFile).mode & 0o777,
        });
        if (spec.stdoutPath) fs.writeFileSync(spec.stdoutPath, scriptedOutput(spec), { mode: 0o600 });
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
        // The CA file is inside the attempt's own workspace, never the uploads or the Local copy.
        expect(call.caFile.startsWith(`${h.localCopyDir}/.tmp/`)).toBe(true);
        // Nothing secret leaves through the tool environment except the database password the tools need.
        expect(JSON.stringify(call.env)).not.toContain(S3_SECRET);
      }
      // Removed with the attempt, so no key material is left in the Local copy or the workspace.
      for (const call of seen) expect(fs.existsSync(call.caFile)).toBe(false);
      expect(fs.existsSync(`${h.localCopyDir}/.tmp`) ? fs.readdirSync(`${h.localCopyDir}/.tmp`) : []).toEqual([]);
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
});
