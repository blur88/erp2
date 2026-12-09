/**
 * Backup settings (#2112). The only values an administrator can change from the
 * Backup & Restore page: the daily Backup time and the retention counts.
 * Backup storage uses the fixed path in backup.config.ts.
 *
 * One validation function guards startup, updates, and stored settings that come
 * back with a restored database. Nothing here reads or writes the database.
 */

/** Malaysia time. It has no daylight saving, so a fixed offset is exact and needs no timezone database. */
export const KUALA_LUMPUR_OFFSET_MS = 8 * 60 * 60 * 1000;

const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** A 24-hour time of day, `HH:mm`, from 00:00 to 23:59. */
const BACKUP_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

export interface BackupSettingsValues {
  /** Daily Backup time in Malaysia time, `HH:mm`. */
  backupTime: string;
  retentionDailyCount: number;
  retentionWeeklyCount: number;
  retentionMonthlyCount: number;
}

export const BACKUP_SETTINGS_FIELDS = [
  'backupTime',
  'retentionDailyCount',
  'retentionWeeklyCount',
  'retentionMonthlyCount',
] as const satisfies readonly (keyof BackupSettingsValues)[];

export const BACKUP_SETTINGS_DEFAULTS: Readonly<BackupSettingsValues> =
  Object.freeze({
    backupTime: '02:00',
    retentionDailyCount: 7,
    retentionWeeklyCount: 4,
    retentionMonthlyCount: 3,
  });

/** Inclusive bounds for the retention counts. */
export const BACKUP_RETENTION_BOUNDS: Readonly<
  Record<
    Exclude<keyof BackupSettingsValues, 'backupTime'>,
    { min: number; max: number; label: string }
  >
> = {
  retentionDailyCount: { min: 1, max: 365, label: 'Daily count' },
  retentionWeeklyCount: { min: 1, max: 104, label: 'Weekly count' },
  retentionMonthlyCount: { min: 1, max: 120, label: 'Monthly count' },
};

export interface BackupSettingsFieldError {
  field: string;
  message: string;
}

export interface BackupSettingsValidation {
  ok: boolean;
  settings?: BackupSettingsValues;
  errors?: BackupSettingsFieldError[];
}

/**
 * Validates a complete settings value. Missing fields, unknown keys, malformed
 * times, non-integers and out-of-range numbers are all errors; nothing is coerced
 * or defaulted.
 */
export function validateBackupSettings(
  input: unknown,
): BackupSettingsValidation {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return {
      ok: false,
      errors: [{ field: 'body', message: 'Backup settings must be an object' }],
    };
  }
  const record = input as Record<string, unknown>;
  const errors: BackupSettingsFieldError[] = [];

  for (const key of Object.keys(record)) {
    if (!(BACKUP_SETTINGS_FIELDS as readonly string[]).includes(key)) {
      errors.push({ field: key, message: 'Unknown setting' });
    }
  }

  const backupTime = record.backupTime;
  if (typeof backupTime !== 'string' || !BACKUP_TIME_PATTERN.test(backupTime)) {
    errors.push({
      field: 'backupTime',
      message:
        'Backup time must be a 24-hour time from 00:00 to 23:59, in HH:mm form',
    });
  }

  for (const field of Object.keys(
    BACKUP_RETENTION_BOUNDS,
  ) as (keyof typeof BACKUP_RETENTION_BOUNDS)[]) {
    const { min, max, label } = BACKUP_RETENTION_BOUNDS[field];
    const value = record[field];
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      errors.push({ field, message: `${label} must be a whole number` });
    } else if (value < min || value > max) {
      errors.push({
        field,
        message: `${label} must be between ${min} and ${max}`,
      });
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    settings: {
      backupTime: record.backupTime as string,
      retentionDailyCount: record.retentionDailyCount as number,
      retentionWeeklyCount: record.retentionWeeklyCount as number,
      retentionMonthlyCount: record.retentionMonthlyCount as number,
    },
  };
}

/** Minutes after Malaysian midnight for a validated `HH:mm` Backup time. */
export function backupTimeMinutes(backupTime: string): number {
  const [hours, minutes] = backupTime.split(':').map(Number);
  return hours * 60 + minutes;
}

/** The Malaysian day index of an instant: whole days since 1970-01-01 in Malaysia time (a Thursday, index 0). */
export function kualaLumpurDay(ms: number): number {
  return Math.floor((ms + KUALA_LUMPUR_OFFSET_MS) / DAY_MS);
}

/** The instant of the Backup time on the given Malaysian day. */
function occurrenceOnDay(day: number, backupTime: string): number {
  return (
    day * DAY_MS +
    backupTimeMinutes(backupTime) * MINUTE_MS -
    KUALA_LUMPUR_OFFSET_MS
  );
}

/**
 * The first daily occurrence of the Backup time strictly after `from`, in Malaysia time (#2112).
 * Used to arm the single pending run, so a change of time never starts a Backup by itself.
 */
export function nextBackupOccurrence(from: Date, backupTime: string): Date {
  const day = kualaLumpurDay(from.getTime());
  const today = occurrenceOnDay(day, backupTime);
  return new Date(
    today > from.getTime() ? today : occurrenceOnDay(day + 1, backupTime),
  );
}

/** The most recent daily occurrence of the Backup time at or before `at`, in Malaysia time (#2112). */
export function latestBackupOccurrence(at: Date, backupTime: string): Date {
  const day = kualaLumpurDay(at.getTime());
  const today = occurrenceOnDay(day, backupTime);
  return new Date(
    today <= at.getTime() ? today : occurrenceOnDay(day - 1, backupTime),
  );
}
