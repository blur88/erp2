import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { readDatabaseTlsPolicy } from './database-tls';

/**
 * SSL configuration utilities for database connections
 */

const logger = new Logger('SSLConfig');

/**
 * Builds the TypeORM `ssl` option from the policy in database-tls.ts.
 *
 * SSL is **opt-in in every environment**, including production. `NODE_ENV` is
 * deliberately not consulted: the deployed topology runs Postgres as an
 * in-compose container on a private Docker network, and that endpoint serves
 * no TLS, so a production-only override made `DB_SSL` a knob the production
 * code path ignored (#1158). Encryption is selected by the flag, not inferred
 * from the environment. In the compose files this flag is fed from the
 * `DATABASE_SSL` variable in `.env`.
 *
 * The PostgreSQL command-line tools read the same policy (backup-postgres-tls.ts),
 * so a Backup and the application cannot disagree about trust or credentials.
 *
 * @param configService - The NestJS config service
 * @returns `false`, or an SSL options object when enabled
 */
export function createSSLConfig(configService: ConfigService): any {
  const policy = readDatabaseTlsPolicy((name) =>
    configService.get<string>(name),
  );
  for (const warning of policy.warnings) logger.warn(warning);

  if (!policy.enabled) {
    return false;
  }

  // Enabled: always validate the server certificate, including its host name.
  const ssl: Record<string, unknown> = { rejectUnauthorized: true };

  // Without a CA the server certificate is validated against Node's default trusted roots (the bundled public
  // certificate authorities), which is correct for a publicly signed certificate. A private CA needs DB_SSL_CA.
  if (policy.ca) {
    ssl.ca = policy.ca;
  }

  if (policy.clientPair) {
    ssl.cert = policy.clientPair.cert;
    ssl.key = policy.clientPair.key;
  }

  return ssl;
}
