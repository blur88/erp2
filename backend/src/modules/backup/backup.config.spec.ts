import { buildPostgresToolEnv, loadBackupConfig, loadHeartbeatConfig, loadRecoveryHold, RECOVERY_ENV } from './backup.config';
import { AGE_RECIPIENT } from './backup-test-fixtures';

const complete = {
  BACKUP_LOCAL_COPY_DIR: '/var/lib/erp/backups',
  BACKUP_S3_REGION: 'ap-southeast-5',
  BACKUP_S3_BUCKET: 'erp-backups',
  BACKUP_S3_ACCESS_KEY_ID: 'AKIA-SECRET-ID',
  BACKUP_S3_SECRET_ACCESS_KEY: 'super-secret-key',
  BACKUP_AGE_RECIPIENT: AGE_RECIPIENT,
};

describe('loadBackupConfig (#2111)', () => {
  it('reads a complete configuration', () => {
    const result = loadBackupConfig(complete);
    expect(result.configured).toBe(true);
    expect(result.config?.s3).toMatchObject({ region: 'ap-southeast-5', bucket: 'erp-backups', forcePathStyle: false });
  });

  it('names missing variables without echoing any value', () => {
    const { BACKUP_S3_SECRET_ACCESS_KEY: _omit, ...partial } = complete;
    const result = loadBackupConfig(partial);
    expect(result).toMatchObject({ configured: false, config: null, missing: ['BACKUP_S3_SECRET_ACCESS_KEY'] });
    expect(JSON.stringify(result)).not.toContain('AKIA-SECRET-ID');
  });

  it('rejects a relative Local copy path and a malformed age recipient', () => {
    const result = loadBackupConfig({
      ...complete,
      BACKUP_LOCAL_COPY_DIR: 'relative/dir',
      BACKUP_AGE_RECIPIENT: 'not-a-recipient',
    });
    expect(result.configured).toBe(false);
    expect(result.invalid).toEqual(['BACKUP_LOCAL_COPY_DIR', 'BACKUP_AGE_RECIPIENT']);
  });
});

describe('buildPostgresToolEnv (#2111)', () => {
  it('passes only the database settings to pg_dump, never S3 credentials', () => {
    const env = buildPostgresToolEnv({
      ...complete,
      PATH: '/usr/bin',
      DB_HOST: 'postgres',
      DB_PORT: '5432',
      DB_USERNAME: 'erp_app',
      DB_PASSWORD: 'db-pass',
      DB_DATABASE: 'erp',
      DB_SSL: 'false',
    });
    expect(env).toMatchObject({ PGHOST: 'postgres', PGUSER: 'erp_app', PGPASSWORD: 'db-pass' });
    // TLS is not part of the connection settings: each attempt adds the TLS files it writes (backup-postgres-tls.ts).
    expect(Object.keys(env).some((key) => key.startsWith('PGSSL'))).toBe(false);
    expect(JSON.stringify(env)).not.toContain('super-secret-key');
    expect(JSON.stringify(env)).not.toContain('AKIA-SECRET-ID');
  });
});

describe('loadHeartbeatConfig (#2115)', () => {
  const primary = 'https://hc-ping.com/aaaaaaaa-0000-4000-8000-000000000001';
  const secondary = 'https://hc-ping.com/bbbbbbbb-0000-4000-8000-000000000002';

  it('reads both URLs with their variable names', () => {
    const result = loadHeartbeatConfig({
      BACKUP_HEARTBEAT_URL_PRIMARY: primary,
      BACKUP_HEARTBEAT_URL_SECONDARY: secondary,
    });
    expect(result.urls).toEqual([
      { name: 'BACKUP_HEARTBEAT_URL_PRIMARY', url: primary },
      { name: 'BACKUP_HEARTBEAT_URL_SECONDARY', url: secondary },
    ]);
    expect(result.missing).toEqual([]);
    expect(result.invalid).toEqual([]);
  });

  it('names a missing URL and keeps the other one', () => {
    const result = loadHeartbeatConfig({ BACKUP_HEARTBEAT_URL_PRIMARY: primary });
    expect(result.urls.map((u) => u.name)).toEqual(['BACKUP_HEARTBEAT_URL_PRIMARY']);
    expect(result.missing).toEqual(['BACKUP_HEARTBEAT_URL_SECONDARY']);
  });

  it('names an invalid URL without echoing it', () => {
    const result = loadHeartbeatConfig({
      BACKUP_HEARTBEAT_URL_PRIMARY: 'ftp://hc-ping.com/secret-token-value',
      BACKUP_HEARTBEAT_URL_SECONDARY: secondary,
    });
    expect(result.invalid).toEqual(['BACKUP_HEARTBEAT_URL_PRIMARY']);
    expect(result.urls.map((u) => u.name)).toEqual(['BACKUP_HEARTBEAT_URL_SECONDARY']);
    expect(JSON.stringify(result)).not.toContain('secret-token-value');
  });
});

describe('loadRecoveryHold (activation guard, #2106, #2113)', () => {
  const allow = RECOVERY_ENV.allowScheduleAndRetention;
  const mark = RECOVERY_ENV.recoveryEnvironment;

  it('activates production only when the marker is exactly false', () => {
    expect(loadRecoveryHold({ [mark]: 'false' })).toEqual({ production: true, recovery: false, held: false, reason: null });
  });

  it('does not treat FALSE or padded false as production: the marker is compared exactly (#2106)', () => {
    for (const value of ['FALSE', ' false ', 'False', 'false\n']) {
      expect(loadRecoveryHold({ [mark]: value })).toMatchObject({ production: false, held: true });
    }
  });

  it('does not treat padded true as a recovery environment, and holds on it', () => {
    for (const value of [' true ', 'TRUE']) {
      expect(loadRecoveryHold({ [mark]: value })).toMatchObject({ production: false, recovery: false, held: true });
    }
  });

  it('holds on an empty marker, and never releases it with the allow flag', () => {
    expect(loadRecoveryHold({ [mark]: '' })).toMatchObject({ production: false, held: true });
    expect(loadRecoveryHold({ [mark]: '', [allow]: 'true' })).toMatchObject({ production: false, held: true });
  });

  it('releases a recovery environment only for the exact allow value true', () => {
    for (const value of [' true ', 'TRUE', 'yes', '1']) {
      expect(loadRecoveryHold({ [mark]: 'true', [allow]: value })).toMatchObject({ recovery: true, held: true });
    }
  });

  it('holds everything when the marker was never set, so omitted configuration activates nothing', () => {
    const hold = loadRecoveryHold({});
    expect(hold).toMatchObject({ production: false, recovery: false, held: true });
    expect(hold.reason).toContain(mark);
  });

  it('holds everything for an empty or invalid marker, and the allow flag cannot release an invalid marker', () => {
    for (const value of ['', '   ', '1', 'yes', 'off', 'productoin']) {
      expect(loadRecoveryHold({ [mark]: value })).toMatchObject({ production: false, held: true });
      expect(loadRecoveryHold({ [mark]: value, [allow]: 'true' })).toMatchObject({ production: false, held: true });
    }
    expect(loadRecoveryHold({ [allow]: 'true' })).toMatchObject({ held: true });
  });

  it('holds scheduling, manual Backups and retention in a recovery environment before the operator allows them', () => {
    const hold = loadRecoveryHold({ [mark]: 'true' });
    expect(hold).toMatchObject({ production: false, recovery: true, held: true });
    expect(hold.reason).toContain(allow);
    for (const value of ['1', 'TRUE_', 'false ', '']) {
      expect(loadRecoveryHold({ [mark]: 'true', [allow]: value })).toMatchObject({ recovery: true, held: true });
    }
  });

  it('releases the hold in a recovery environment only when the operator sets the allow flag to exactly true', () => {
    expect(loadRecoveryHold({ [mark]: 'true', [allow]: 'true' })).toEqual({
      production: false,
      recovery: true,
      held: false,
      reason: null,
    });
  });

  it('never reports a recovery environment as production, so it cannot send heartbeat pings', () => {
    expect(loadRecoveryHold({ [mark]: 'true', [allow]: 'true' }).production).toBe(false);
  });

  it('does not leak the values of other variables into its reason', () => {
    const hold = loadRecoveryHold({ [mark]: 'true', BACKUP_S3_SECRET_ACCESS_KEY: 'secret-value' });
    expect(JSON.stringify(hold)).not.toContain('secret-value');
  });
});
