/**
 * The one reading of the database TLS settings: DB_SSL, DB_SSL_CA, DB_SSL_CERT and DB_SSL_KEY (#1158, #1159).
 *
 * Node (TypeORM, through ssl.config.ts) and the PostgreSQL command-line tools (the Backup, through
 * backup-postgres-tls.ts) both take their policy from here, so they cannot disagree about whether a connection
 * is encrypted, which authority signs the server certificate, or which client credentials are presented.
 *
 * Values are PEM content. That is the form the application has always accepted, and the form the CI TLS job
 * supplies. libpq takes file paths only, so the Backup writes the content to files in its own workspace; this
 * module never reads a file.
 */

export interface DatabaseTlsPolicy {
  /** True only when DB_SSL is exactly `true`. Anything else is a plaintext connection, as before. */
  enabled: boolean;
  /** PEM content of the CA that signs the server certificate. Null means the system trust store. */
  ca: string | null;
  /** Client credentials, present only as a complete pair. */
  clientPair: { cert: string; key: string } | null;
  /** Explanations for values that were ignored. They name variables and never contain their values. */
  warnings: string[];
}

export function readDatabaseTlsPolicy(
  get: (name: string) => string | undefined,
): DatabaseTlsPolicy {
  if (get('DB_SSL') !== 'true') {
    return { enabled: false, ca: null, clientPair: null, warnings: [] };
  }

  // Server trust and client authentication are independent (#1159). A CA alone is the private or managed-CA
  // shape. Client credentials do not need a custom CA; a publicly signed server can still be given them.
  const ca = get('DB_SSL_CA') || null;
  const cert = get('DB_SSL_CERT') || null;
  const key = get('DB_SSL_KEY') || null;

  const warnings: string[] = [];
  let clientPair: DatabaseTlsPolicy['clientPair'] = null;
  if (cert && key) {
    clientPair = { cert, key };
  } else if (cert || key) {
    warnings.push(
      `DB_SSL_${cert ? 'CERT' : 'KEY'} is set but DB_SSL_${cert ? 'KEY' : 'CERT'} is not; ` +
        'client certificate authentication needs both. Ignoring the incomplete pair and ' +
        'connecting with server validation only.',
    );
  }

  return { enabled: true, ca, clientPair, warnings };
}
