import {
  buildManifest,
  formatRecoveryPoint,
  parseManifest,
} from './backup-manifest';

const RP = '20261128T101500123Z';
const SHA = 'a'.repeat(64);

describe('backup manifest (#2111)', () => {
  it('formats the recovery point as fixed-width UTC that sorts by time', () => {
    expect(formatRecoveryPoint(new Date('2026-11-28T10:15:00.123Z'))).toBe(RP);
    expect(formatRecoveryPoint(new Date('2026-11-28T10:15:00.124Z')) > RP).toBe(
      true,
    );
  });

  it('holds only the v2 spec fields', () => {
    const manifest = buildManifest({
      recoveryPoint: RP,
      release: 'unreleased',
      serverMajor: 19,
      clientMajor: 19,
      archiveSize: 42,
      archiveSha256: SHA,
    });
    expect(Object.keys(manifest).sort()).toEqual(
      [
        'archive',
        'checks',
        'format_version',
        'postgres',
        'recovery_point',
        'release',
      ].sort(),
    );
  });

  it('writes the unencrypted v2 archive contract (#2143)', () => {
    const manifest = buildManifest({
      recoveryPoint: RP,
      release: '1.2.3',
      serverMajor: 19,
      clientMajor: 19,
      archiveSize: 42,
      archiveSha256: SHA,
    });
    expect(manifest.format_version).toBe(2);
    expect(manifest.archive.name).toBe('backup.tar');
    expect(manifest).not.toHaveProperty('age_recipient_fingerprint');
    expect(manifest.checks).not.toHaveProperty('decryption');
    expect(
      parseManifest(JSON.stringify({ ...manifest, format_version: 1 }), RP),
    ).toEqual({
      manifest: null,
      reason: 'unsupported manifest format version',
    });
  });

  it('round-trips a manifest it wrote', () => {
    const manifest = buildManifest({
      recoveryPoint: RP,
      release: '1.2.3',
      serverMajor: 19,
      clientMajor: 19,
      archiveSize: 42,
      archiveSha256: SHA,
    });
    expect(parseManifest(JSON.stringify(manifest), RP)).toEqual({
      manifest,
      reason: null,
    });
  });

  it.each([
    ['not JSON', '{', 'manifest is not valid JSON'],
    ['an array', '[]', 'manifest is not an object'],
    [
      'the wrong format version',
      JSON.stringify({ format_version: 1 }),
      'unsupported manifest format version',
    ],
  ])('rejects %s as malformed', (_label, text, reason) => {
    expect(parseManifest(text, RP)).toEqual({ manifest: null, reason });
  });

  it('rejects a manifest whose recovery point does not match its prefix', () => {
    const manifest = buildManifest({
      recoveryPoint: '20260101T000000000Z',
      release: '1.2.3',
      serverMajor: 19,
      clientMajor: 19,
      archiveSize: 1,
      archiveSha256: SHA,
    });
    expect(parseManifest(JSON.stringify(manifest), RP).reason).toBe(
      'recovery point does not match its prefix',
    );
  });

  it('rejects a manifest whose dump check failed', () => {
    const manifest: any = buildManifest({
      recoveryPoint: RP,
      release: '1.2.3',
      serverMajor: 19,
      clientMajor: 19,
      archiveSize: 1,
      archiveSha256: SHA,
    });
    manifest.checks.dump_readable = 'failed';
    expect(parseManifest(JSON.stringify(manifest), RP).reason).toBe(
      'check results are invalid',
    );
  });
});
