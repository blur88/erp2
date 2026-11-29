import { computeRpo, RPO_BREACH_MINUTES, RPO_WARNING_MINUTES } from './backup-protection';

describe('computeRpo (#2115)', () => {
  // Recovery point 10:15:00.123 UTC: the moment its snapshot was requested.
  const recoveryPoint = '20261128T101500123Z';
  const at = (minutes: number, extraMs = 0) =>
    new Date(new Date('2026-11-28T10:15:00.123Z').getTime() + minutes * 60_000 + extraMs);

  it('uses the 45 and 60 minute thresholds', () => {
    expect(RPO_WARNING_MINUTES).toBe(45);
    expect(RPO_BREACH_MINUTES).toBe(60);
  });

  it('is healthy under 45 minutes', () => {
    expect(computeRpo(recoveryPoint, at(0))).toMatchObject({ state: 'healthy', ageMinutes: 0, recoveryPoint });
    expect(computeRpo(recoveryPoint, at(44, 59_999))).toMatchObject({ state: 'healthy', ageMinutes: 44 });
  });

  it('is a warning from 45 up to under 60 minutes', () => {
    expect(computeRpo(recoveryPoint, at(45))).toMatchObject({ state: 'warning', ageMinutes: 45 });
    expect(computeRpo(recoveryPoint, at(59, 59_999))).toMatchObject({ state: 'warning', ageMinutes: 59 });
  });

  it('is an RPO breach from 60 minutes', () => {
    expect(computeRpo(recoveryPoint, at(60))).toMatchObject({ state: 'breach', ageMinutes: 60 });
    expect(computeRpo(recoveryPoint, at(600))).toMatchObject({ state: 'breach', ageMinutes: 600 });
  });

  it('is unknown when there is no Verified Backup, with no age', () => {
    expect(computeRpo(null, at(0))).toEqual({ state: 'unknown', ageMinutes: null, recoveryPoint: null });
  });

  it('is unknown when the recovery point lies in the future (the clock went back)', () => {
    expect(computeRpo(recoveryPoint, at(-1))).toEqual({ state: 'unknown', ageMinutes: null, recoveryPoint });
  });
});
