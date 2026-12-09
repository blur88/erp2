/** Fixed container mount destination; a missing mount must never be created by the backend. */
export const BACKUP_STORAGE_PATH = '/var/lib/erp-backups';

export interface BackupConfig {
  storageDir: string;
}

/**
 * Connection environment for pg_dump, pg_dumpall and pg_restore. Only the database settings: the tools never
 * receive anything else. TLS is not part of it. The attempt adds the TLS files it writes for this run
 * (backup-postgres-tls.ts), so the tools and the application read one policy (database-tls.ts).
 */
export function buildPostgresToolEnv(
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    PATH: env.PATH,
    PGHOST: env.DB_HOST,
    PGPORT: env.DB_PORT || '5432',
    PGUSER: env.DB_USERNAME,
    PGPASSWORD: env.DB_PASSWORD,
    PGDATABASE: env.DB_DATABASE,
  };
}

/**
 * Activation guard for Backups (#2106, #2113). The marker is the only switch between a production host and
 * a recovery environment, and it is explicit:
 *
 * - `false` is a production host: Backups, scheduling, catch-up and retention run.
 * - `true` is a recovery environment, booted from a restored database. Its Backups (manual, scheduled and
 *   catch-up), startup cleanup and retention are held until the operator sets the allow flag to exactly `true`.
 * - Anything else (unset, empty or an invalid value) is invalid activation config. It holds everything, and the
 *   allow flag cannot release it.
 *
 * Nothing here is persistent state or a lock: the decision is read from the environment on every start.
 */
export const RECOVERY_ENV = {
  recoveryEnvironment: 'BACKUP_RECOVERY_ENVIRONMENT',
  allowScheduleAndRetention: 'BACKUP_RECOVERY_ALLOW_SCHEDULING_AND_RETENTION',
} as const;

export interface RecoveryHold {
  /** True when the environment is marked as a recovery environment (`true`). */
  recovery: boolean;
  /** True when Backups (manual, scheduled and catch-up), startup cleanup and retention are held. */
  held: boolean;
  /** Shown in Backup status. Names variables only, never values. */
  reason: string | null;
}

/** Pure: reads the activation marker and the allow flag, and reports what is held. */
export function loadRecoveryHold(
  env: NodeJS.ProcessEnv = process.env,
): RecoveryHold {
  // Exact values only: no trimming and no case folding, so `FALSE` or ` false ` is not production (#2106).
  const marker = env[RECOVERY_ENV.recoveryEnvironment] ?? '';
  if (marker === 'false') return { recovery: false, held: false, reason: null };

  if (marker !== 'true') {
    return {
      recovery: false,
      held: true,
      reason:
        `${RECOVERY_ENV.recoveryEnvironment} must be exactly false on a production host or true on a recovery environment, ` +
        `so Backups (manual, scheduled and catch-up), startup cleanup and retention are held until it is set.`,
    };
  }

  const allowed =
    (env[RECOVERY_ENV.allowScheduleAndRetention] ?? '') === 'true';
  if (allowed) return { recovery: true, held: false, reason: null };

  return {
    recovery: true,
    held: true,
    reason:
      `This is a recovery environment, so Backups (manual, scheduled and catch-up), startup cleanup and retention are held ` +
      `to protect the Backup storage. After checking the restored Backup settings, set ${RECOVERY_ENV.allowScheduleAndRetention}=true ` +
      `and restart to allow them.`,
  };
}
