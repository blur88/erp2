import {
  BACKUP_SETTINGS_DEFAULTS,
  latestBackupOccurrence,
  nextBackupOccurrence,
  validateBackupSettings,
} from './backup-settings';

const valid = {
  backupTime: '02:00',
  retentionDailyCount: 7,
  retentionWeeklyCount: 4,
  retentionMonthlyCount: 3,
};

describe('validateBackupSettings (#2112)', () => {
  it('accepts the defaults', () => {
    expect(BACKUP_SETTINGS_DEFAULTS).toEqual(valid);
    expect(validateBackupSettings(valid)).toEqual({
      ok: true,
      settings: valid,
    });
  });

  it.each(['00:00', '02:00', '09:30', '23:59'])(
    'accepts the 24-hour Backup time %s',
    (backupTime) => {
      expect(validateBackupSettings({ ...valid, backupTime }).ok).toBe(true);
    },
  );

  it.each([
    '24:00',
    '23:60',
    '2:00',
    '02:0',
    '0200',
    '02:00:00',
    '12am',
    '',
    ' 02:00',
    '02:00 ',
    'noon',
  ])(
    'rejects the malformed Backup time %j, naming only the field',
    (backupTime) => {
      const result = validateBackupSettings({ ...valid, backupTime });
      expect(result.ok).toBe(false);
      expect(result.errors).toEqual([
        {
          field: 'backupTime',
          message:
            'Backup time must be a 24-hour time from 00:00 to 23:59, in HH:mm form',
        },
      ]);
    },
  );

  it('rejects a non-string Backup time', () => {
    expect(
      validateBackupSettings({ ...valid, backupTime: 200 }).errors?.map(
        (e) => e.field,
      ),
    ).toEqual(['backupTime']);
  });

  it('rejects the retired interval and window, as unknown settings', () => {
    const result = validateBackupSettings({
      ...valid,
      intervalMinutes: 30,
      retentionWindowHours: 24,
    });
    expect(result.errors?.map((e) => e.field).sort()).toEqual([
      'intervalMinutes',
      'retentionWindowHours',
    ]);
  });

  it('keeps the count bounds', () => {
    expect(
      validateBackupSettings({ ...valid, retentionDailyCount: 0 }).errors?.map(
        (e) => e.field,
      ),
    ).toEqual(['retentionDailyCount']);
    expect(
      validateBackupSettings({
        ...valid,
        retentionWeeklyCount: 105,
      }).errors?.map((e) => e.field),
    ).toEqual(['retentionWeeklyCount']);
    expect(
      validateBackupSettings({
        ...valid,
        retentionMonthlyCount: 1.5,
      }).errors?.map((e) => e.field),
    ).toEqual(['retentionMonthlyCount']);
  });

  it('rejects a missing object and a missing field', () => {
    expect(validateBackupSettings(null).ok).toBe(false);
    expect(validateBackupSettings([]).ok).toBe(false);
    const { backupTime: _omit, ...partial } = valid;
    expect(validateBackupSettings(partial).errors?.map((e) => e.field)).toEqual(
      ['backupTime'],
    );
  });
});

describe('Backup occurrences in Malaysia time (#2112)', () => {
  // Malaysia is UTC+8 with no daylight saving. The times below are written in UTC.
  const utc = (iso: string) => new Date(iso);

  it("takes the next day when today's occurrence has already passed", () => {
    // 08:30 Malaysia on 29 Nov: today's 02:00 has passed, so the next run is 02:00 on 30 Nov (18:00 UTC on 29 Nov).
    expect(
      nextBackupOccurrence(utc('2026-11-29T00:30:00.000Z'), '02:00'),
    ).toEqual(utc('2026-11-29T18:00:00.000Z'));
  });

  it('takes the occurrence later today when it is still to come', () => {
    // 01:00 Malaysia on 29 Nov: the 02:00 run is one hour away.
    expect(
      nextBackupOccurrence(utc('2026-11-28T17:00:00.000Z'), '02:00'),
    ).toEqual(utc('2026-11-28T18:00:00.000Z'));
  });

  it('is strictly after the instant it is asked from', () => {
    expect(
      nextBackupOccurrence(utc('2026-11-28T18:00:00.000Z'), '02:00'),
    ).toEqual(utc('2026-11-29T18:00:00.000Z'));
  });

  it('gives Malaysian midnight for 00:00, however the process timezone is set', () => {
    // 00:00 Malaysia on 29 Nov is 16:00 UTC on 28 Nov.
    expect(
      nextBackupOccurrence(utc('2026-11-28T15:59:59.999Z'), '00:00'),
    ).toEqual(utc('2026-11-28T16:00:00.000Z'));
    expect(
      nextBackupOccurrence(utc('2026-11-28T16:00:00.000Z'), '00:00'),
    ).toEqual(utc('2026-11-29T16:00:00.000Z'));
  });

  it('gives 23:59 Malaysia as the last minute of the Malaysian day', () => {
    expect(
      nextBackupOccurrence(utc('2026-11-28T15:58:00.000Z'), '23:59'),
    ).toEqual(utc('2026-11-28T15:59:00.000Z'));
    expect(
      nextBackupOccurrence(utc('2026-11-28T15:59:00.000Z'), '23:59'),
    ).toEqual(utc('2026-11-29T15:59:00.000Z'));
  });

  it('gives the most recent occurrence at or before the instant', () => {
    expect(
      latestBackupOccurrence(utc('2026-11-29T00:30:00.000Z'), '02:00'),
    ).toEqual(utc('2026-11-28T18:00:00.000Z'));
    expect(
      latestBackupOccurrence(utc('2026-11-28T18:00:00.000Z'), '02:00'),
    ).toEqual(utc('2026-11-28T18:00:00.000Z'));
    expect(
      latestBackupOccurrence(utc('2026-11-28T17:59:59.999Z'), '02:00'),
    ).toEqual(utc('2026-11-27T18:00:00.000Z'));
  });

  it('keeps the next and the latest occurrence one day apart', () => {
    const at = utc('2026-11-29T12:00:00.000Z');
    const latest = latestBackupOccurrence(at, '09:00');
    const next = nextBackupOccurrence(at, '09:00');
    expect(next.getTime() - latest.getTime()).toBe(24 * 60 * 60 * 1000);
  });
});
