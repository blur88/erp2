import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ConfigService } from '@nestjs/config';
import { readDatabaseTlsPolicy } from '../../config/database-tls';
import { createSSLConfig } from '../../config/ssl.config';
import { writeLibpqTlsEnv } from './backup-postgres-tls';

describe('writeLibpqTlsEnv (#2106 TLS, libpq side)', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-tls-'));
    fs.chmodSync(dir, 0o700);
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const policyFrom = (values: Record<string, string | undefined>) =>
    readDatabaseTlsPolicy((name) => values[name]);

  it('disables TLS for the tools and writes nothing when DB_SSL is not true', async () => {
    const env = await writeLibpqTlsEnv(
      policyFrom({ DB_SSL: 'false', DB_SSL_CA: 'ca-pem' }),
      dir,
    );

    expect(env).toEqual({ PGSSLMODE: 'disable' });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('verifies against the system trust store when no CA is given, and never silently disables it', async () => {
    const env = await writeLibpqTlsEnv(policyFrom({ DB_SSL: 'true' }), dir);

    expect(env).toEqual({ PGSSLMODE: 'verify-full', PGSSLROOTCERT: 'system' });
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('writes the CA content to a private file and points libpq at it', async () => {
    const env = await writeLibpqTlsEnv(
      policyFrom({ DB_SSL: 'true', DB_SSL_CA: 'CA-PEM-BODY' }),
      dir,
    );

    expect(env.PGSSLMODE).toBe('verify-full');
    expect(env.PGSSLROOTCERT).toBe(path.join(dir, 'server-ca.pem'));
    expect(fs.readFileSync(env.PGSSLROOTCERT as string, 'utf8')).toBe(
      'CA-PEM-BODY\n',
    );
    expect(fileMode(env.PGSSLROOTCERT as string)).toBe(0o600);
  });

  it('writes a complete client pair to private files', async () => {
    const env = await writeLibpqTlsEnv(
      policyFrom({
        DB_SSL: 'true',
        DB_SSL_CA: 'CA-PEM',
        DB_SSL_CERT: 'CERT-PEM',
        DB_SSL_KEY: 'KEY-PEM',
      }),
      dir,
    );

    expect(fs.readFileSync(env.PGSSLCERT as string, 'utf8')).toBe('CERT-PEM\n');
    expect(fs.readFileSync(env.PGSSLKEY as string, 'utf8')).toBe('KEY-PEM\n');
    expect(fileMode(env.PGSSLCERT as string)).toBe(0o600);
    expect(fileMode(env.PGSSLKEY as string)).toBe(0o600);
  });

  it('never passes an incomplete client pair to libpq, which would fail on a missing key', async () => {
    const env = await writeLibpqTlsEnv(
      policyFrom({ DB_SSL: 'true', DB_SSL_CERT: 'CERT-PEM' }),
      dir,
    );

    expect(env).not.toHaveProperty('PGSSLCERT');
    expect(env).not.toHaveProperty('PGSSLKEY');
    expect(env.PGSSLMODE).toBe('verify-full');
  });

  // One interpretation of the policy: the application and the tools must read the same CA and the same pair,
  // and both must verify the server. A divergence here is a correctness failure, not a style issue (#1159).
  it.each([
    ['system store', { DB_SSL: 'true' }],
    ['CA only', { DB_SSL: 'true', DB_SSL_CA: 'CA-PEM' }],
    [
      'pair only',
      { DB_SSL: 'true', DB_SSL_CERT: 'CERT-PEM', DB_SSL_KEY: 'KEY-PEM' },
    ],
    [
      'CA and pair',
      {
        DB_SSL: 'true',
        DB_SSL_CA: 'CA-PEM',
        DB_SSL_CERT: 'CERT-PEM',
        DB_SSL_KEY: 'KEY-PEM',
      },
    ],
    [
      'incomplete pair',
      { DB_SSL: 'true', DB_SSL_CA: 'CA-PEM', DB_SSL_KEY: 'KEY-PEM' },
    ],
    ['disabled', { DB_SSL: 'false', DB_SSL_CA: 'CA-PEM' }],
  ])(
    'gives libpq the same material the application uses: %s',
    async (_label, values) => {
      const configService = {
        get: (name: string, fallback?: string) =>
          values[name as keyof typeof values] ?? fallback,
      } as unknown as ConfigService;
      const ssl = createSSLConfig(configService);
      const env = await writeLibpqTlsEnv(policyFrom(values), dir);

      if (ssl === false) {
        expect(env).toEqual({ PGSSLMODE: 'disable' });
        return;
      }
      expect(ssl.rejectUnauthorized).toBe(true);
      expect(env.PGSSLMODE).toBe('verify-full');
      if (ssl.ca) {
        expect(readOrNull(env.PGSSLROOTCERT)).toBe(`${ssl.ca}\n`);
      } else {
        expect(env.PGSSLROOTCERT).toBe('system');
      }
      if (ssl.cert && ssl.key) {
        expect(readOrNull(env.PGSSLCERT)).toBe(`${ssl.cert}\n`);
        expect(readOrNull(env.PGSSLKEY)).toBe(`${ssl.key}\n`);
      } else {
        expect(env).not.toHaveProperty('PGSSLCERT');
        expect(env).not.toHaveProperty('PGSSLKEY');
      }
    },
  );

  function fileMode(filePath: string): number {
    return fs.statSync(filePath).mode & 0o777;
  }

  function readOrNull(filePath: string | undefined): string | null {
    if (!filePath || filePath === 'system') return null;
    return fs.readFileSync(filePath, 'utf8');
  }
});
