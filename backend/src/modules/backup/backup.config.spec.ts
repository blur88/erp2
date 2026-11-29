import { buildPostgresToolEnv, loadBackupConfig, loadRecoveryHold, RECOVERY_ENV } from './backup.config';
import { AGE_RECIPIENT } from './backup-test-fixtures';

const complete = {
  BACKUP_STORAGE_DIR: '/var/lib/erp-backups',
  BACKUP_AGE_RECIPIENT: AGE_RECIPIENT,
};

describe('loadBackupConfig (#2111)', () => {
  it('reads a complete configuration with only the storage directory and the age recipient', () => {
    const result = loadBackupConfig(complete);
    expect(result).toEqual({
      configured: true,
      missing: [],
      invalid: [],
      config: { storageDir: '/var/lib/erp-backups', ageRecipient: AGE_RECIPIENT },
    });
  });

  it('names a missing variable', () => {
    const { BACKUP_STORAGE_DIR: _omit, ...partial } = complete;
    expect(loadBackupConfig(partial)).toMatchObject({ configured: false, config: null, missing: ['BACKUP_STORAGE_DIR'] });
  });

  it('rejects a relative storage directory and a malformed age recipient, naming each without echoing it', () => {
    const result = loadBackupConfig({ ...complete, BACKUP_STORAGE_DIR: 'relative/dir', BACKUP_AGE_RECIPIENT: 'not-a-recipient' });
    expect(result.configured).toBe(false);
    expect(result.invalid).toEqual(['BACKUP_STORAGE_DIR', 'BACKUP_AGE_RECIPIENT']);
    expect(JSON.stringify(result)).not.toContain('relative/dir');
  });

  it('no longer reads the retired cloud or monitoring variables', () => {
    const result = loadBackupConfig({
      ...complete,
      BACKUP_S3_BUCKET: 'retired-bucket-name',
      BACKUP_HEARTBEAT_URL_PRIMARY: 'https://hc.test/x',
    });
    expect(result).toMatchObject({ configured: true, missing: [], invalid: [] });
    expect(JSON.stringify(result)).not.toContain('retired-bucket-name');
  });
});

describe('buildPostgresToolEnv (#2111)', () => {
  it('passes only the database settings to the PostgreSQL tools', () => {
    const env = buildPostgresToolEnv({
      PATH: '/usr/bin',
      DB_HOST: 'db',
      DB_PORT: '5432',
      DB_USERNAME: 'erp_app',
      DB_PASSWORD: 'db-pass',
      DB_DATABASE: 'erp',
      BACKUP_AGE_RECIPIENT: AGE_RECIPIENT,
      BACKUP_STORAGE_DIR: '/var/lib/erp-backups',
    });
    expect(Object.keys(env).sort()).toEqual(['PATH', 'PGDATABASE', 'PGHOST', 'PGPASSWORD', 'PGPORT', 'PGUSER']);
  });
});

describe('loadRecoveryHold (activation guard, #2106, #2113)', () => {
  const allow = RECOVERY_ENV.allowScheduleAndRetention;
  const mark = RECOVERY_ENV.recoveryEnvironment;

  it('activates production only when the marker is exactly false', () => {
    expect(loadRecoveryHold({ [mark]: 'false' })).toEqual({ recovery: false, held: false, reason: null });
  });

  it('does not treat FALSE or padded false as production: the marker is compared exactly (#2106)', () => {
    for (const value of ['FALSE', ' false ', 'False', 'false\n']) {
      expect(loadRecoveryHold({ [mark]: value })).toMatchObject({ recovery: false, held: true });
    }
  });

  it('does not treat padded true as a recovery environment, and holds on it', () => {
    for (const value of [' true ', 'TRUE']) {
      expect(loadRecoveryHold({ [mark]: value })).toMatchObject({ recovery: false, held: true });
    }
  });

  it('holds on an empty marker, and never releases it with the allow flag', () => {
    expect(loadRecoveryHold({ [mark]: '' })).toMatchObject({ held: true });
    expect(loadRecoveryHold({ [mark]: '', [allow]: 'true' })).toMatchObject({ held: true });
  });

  it('releases a recovery environment only for the exact allow value true', () => {
    for (const value of [' true ', 'TRUE', 'yes', '1']) {
      expect(loadRecoveryHold({ [mark]: 'true', [allow]: value })).toMatchObject({ recovery: true, held: true });
    }
  });

  it('holds everything when the marker was never set, so omitted configuration activates nothing', () => {
    const hold = loadRecoveryHold({});
    expect(hold).toMatchObject({ recovery: false, held: true });
    expect(hold.reason).toContain(mark);
  });

  it('holds everything for an empty or invalid marker, and the allow flag cannot release an invalid marker', () => {
    for (const value of ['', '   ', '1', 'yes', 'off', 'productoin']) {
      expect(loadRecoveryHold({ [mark]: value })).toMatchObject({ held: true });
      expect(loadRecoveryHold({ [mark]: value, [allow]: 'true' })).toMatchObject({ held: true });
    }
    expect(loadRecoveryHold({ [allow]: 'true' })).toMatchObject({ held: true });
  });

  it('holds Backups, startup cleanup and retention in a recovery environment before the operator allows them', () => {
    const hold = loadRecoveryHold({ [mark]: 'true' });
    expect(hold).toMatchObject({ recovery: true, held: true });
    expect(hold.reason).toContain(allow);
    for (const value of ['1', 'TRUE_', 'false ', '']) {
      expect(loadRecoveryHold({ [mark]: 'true', [allow]: value })).toMatchObject({ recovery: true, held: true });
    }
  });

  it('releases the hold in a recovery environment only when the operator sets the allow flag to exactly true', () => {
    expect(loadRecoveryHold({ [mark]: 'true', [allow]: 'true' })).toEqual({ recovery: true, held: false, reason: null });
  });

  it('does not leak the values of other variables into its reason', () => {
    const hold = loadRecoveryHold({ [mark]: 'true', BACKUP_STORAGE_DIR: '/secret/location' });
    expect(JSON.stringify(hold)).not.toContain('/secret/location');
  });
});
