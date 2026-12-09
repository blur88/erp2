import { computeRpo, RPO_TARGET_HOURS } from './backup-protection';

describe('computeRpo (#2115)', () => {
  // Recovery point 10:15:00.123 UTC on 28 Nov: the moment its snapshot was requested.
  const recoveryPoint = '20261128T101500123Z';
  const at = (minutes: number, extraMs = 0) =>
    new Date(
      new Date('2026-11-28T10:15:00.123Z').getTime() +
        minutes * 60_000 +
        extraMs,
    );
  const readable = (now: Date, newest: string | null = recoveryPoint) => ({
    storageReadable: true,
    newestVerifiedRecoveryPoint: newest,
    now,
  });

  it('targets a 24-hour RPO', () => {
    expect(RPO_TARGET_HOURS).toBe(24);
  });

  it('is recent while the newest Verified Backup is under 24 hours old', () => {
    expect(computeRpo(readable(at(0)))).toEqual({
      state: 'recent',
      ageMinutes: 0,
      recoveryPoint,
    });
    expect(computeRpo(readable(at(24 * 60 - 1, 59_999)))).toMatchObject({
      state: 'recent',
      ageMinutes: 1439,
    });
  });

  it('is overdue from exactly 24 hours, the RPO breach', () => {
    expect(computeRpo(readable(at(24 * 60)))).toEqual({
      state: 'overdue',
      ageMinutes: 1440,
      recoveryPoint,
    });
    expect(computeRpo(readable(at(72 * 60)))).toMatchObject({
      state: 'overdue',
      ageMinutes: 4320,
    });
  });

  it('is none when storage is readable but holds no Verified Backup', () => {
    expect(computeRpo(readable(at(0), null))).toEqual({
      state: 'none',
      ageMinutes: null,
      recoveryPoint: null,
    });
  });

  it('is unknown when storage cannot be read, even though a Backup was seen before', () => {
    expect(
      computeRpo({
        storageReadable: false,
        newestVerifiedRecoveryPoint: null,
        now: at(0),
      }),
    ).toEqual({
      state: 'unknown',
      ageMinutes: null,
      recoveryPoint: null,
    });
  });

  it('is unknown when the Recovery point lies in the future, because the clock went back', () => {
    expect(computeRpo(readable(at(-1)))).toEqual({
      state: 'unknown',
      ageMinutes: null,
      recoveryPoint,
    });
  });
});
