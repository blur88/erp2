import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import type { DatabaseTlsPolicy } from '../../config/database-tls';

/**
 * Turns the application's TLS policy (database-tls.ts) into the environment the PostgreSQL command-line
 * tools need. libpq reads certificates and keys from file paths only, so the PEM content is written into the
 * private staging directory outside Backup storage, mode 0600, and removed when the attempt ends. Nothing is
 * logged and nothing is written into a manifest.
 *
 * Verification is never weakened. `verify-full` checks the certificate chain and the host name, the same as
 * `rejectUnauthorized: true` in Node. A missing CA selects the system trust store explicitly, because libpq
 * otherwise looks for a root certificate file that does not exist.
 *
 * @param dir - The attempt's private staging directory, which already has mode 0700
 */
export async function writeLibpqTlsEnv(
  policy: DatabaseTlsPolicy,
  dir: string,
): Promise<NodeJS.ProcessEnv> {
  if (!policy.enabled) {
    return { PGSSLMODE: 'disable' };
  }

  const env: NodeJS.ProcessEnv = { PGSSLMODE: 'verify-full' };
  // `system` is the libpq 16+ name for the platform trust store. The Backup tools are PostgreSQL 19.
  env.PGSSLROOTCERT = policy.ca
    ? await writeSecret(dir, 'server-ca.pem', policy.ca)
    : 'system';
  if (policy.clientPair) {
    env.PGSSLCERT = await writeSecret(
      dir,
      'client-cert.pem',
      policy.clientPair.cert,
    );
    env.PGSSLKEY = await writeSecret(
      dir,
      'client-key.pem',
      policy.clientPair.key,
    );
  }
  return env;
}

async function writeSecret(
  dir: string,
  name: string,
  pem: string,
): Promise<string> {
  const filePath = path.join(dir, name);
  // `wx` refuses to reuse a file, and the mode is set on creation and again in case the umask widened it.
  await fsp.writeFile(filePath, pem.endsWith('\n') ? pem : `${pem}\n`, {
    mode: 0o600,
    flag: 'wx',
  });
  await fsp.chmod(filePath, 0o600);
  return filePath;
}
