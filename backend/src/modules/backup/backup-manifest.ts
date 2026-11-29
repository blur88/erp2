import { createHash } from 'node:crypto';

export const MANIFEST_FORMAT_VERSION = 1;
export const ARCHIVE_NAME = 'backup.tar.age';
export const MANIFEST_NAME = 'manifest.json';
/** Written first under this name, then renamed to MANIFEST_NAME, which publishes the Backup (#2111). */
export const MANIFEST_TEMP_NAME = 'manifest.json.tmp';
/**
 * Written into a Backup's directory before its manifest, and removed only after the manifest reads back. A directory
 * that still holds it is an unresolved publication: never listed, never Verified, and withdrawn at startup (#2106).
 */
export const PUBLISHING_MARKER = 'publishing';
export const UNRELEASED = 'unreleased';

/**
 * The one definition of a Verified Backup's Release: a known Release. A complete
 * Backup whose Release is unknown stays visible and restorable, but it is not
 * Verified, so it never sends a success signal, counts towards the RPO, or takes the
 * place of a Verified Backup in retention (#2106, #2115).
 */
export const isVerifiedRelease = (release: string): boolean => release !== UNRELEASED;

/**
 * The plaintext manifest published last. It holds only what the spec lists:
 * no credentials, password hashes or keys.
 */
export interface BackupManifest {
  format_version: number;
  recovery_point: string;
  release: string;
  postgres: { server_major: number; client_major: number };
  archive: { name: string; size: number; sha256: string };
  age_recipient_fingerprint: string;
  checks: {
    uploads_references: 'passed';
    dump_readable: 'passed';
    application_role_in_globals: 'passed';
    decryption: 'not verified';
  };
}

const RECOVERY_POINT = /^\d{8}T\d{9}Z$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const RELEASE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$|^unreleased$/;

/**
 * Recovery point: the UTC time the snapshot's data is as of, as `YYYYMMDDTHHMMSSmmmZ`. The attempt takes its
 * snapshot after it has started (version check first), so this is not the attempt's start time. It is the Node clock
 * reading taken just before the snapshot is requested, and the snapshot exists no earlier than that reading.
 * Fixed width, so lexical order is time order.
 */
export function formatRecoveryPoint(date: Date): string {
  const iso = date.toISOString(); // 2026-11-28T10:15:00.123Z
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}${iso.slice(20, 23)}Z`;
}

export function isRecoveryPoint(value: string): boolean {
  return RECOVERY_POINT.test(value);
}

/** SHA-256 of the recipient string, so the manifest identifies the key without holding it. */
export function fingerprintOf(ageRecipient: string): string {
  return createHash('sha256').update(ageRecipient, 'utf8').digest('hex');
}

export interface ManifestInput {
  recoveryPoint: string;
  release: string;
  serverMajor: number;
  clientMajor: number;
  archiveSize: number;
  archiveSha256: string;
  ageRecipient: string;
}

export function buildManifest(input: ManifestInput): BackupManifest {
  return {
    format_version: MANIFEST_FORMAT_VERSION,
    recovery_point: input.recoveryPoint,
    release: input.release,
    postgres: { server_major: input.serverMajor, client_major: input.clientMajor },
    archive: { name: ARCHIVE_NAME, size: input.archiveSize, sha256: input.archiveSha256 },
    age_recipient_fingerprint: fingerprintOf(input.ageRecipient),
    checks: {
      uploads_references: 'passed',
      dump_readable: 'passed',
      application_role_in_globals: 'passed',
      decryption: 'not verified',
    },
  };
}

/** Exactly one of the two fields is set. */
export interface ManifestParseResult {
  manifest: BackupManifest | null;
  reason: string | null;
}

const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * Validates manifest text read back from storage. Anything that is not exactly
 * the shape this module writes is malformed, and it is reported as such rather
 * than treated as a missing Backup.
 */
export function parseManifest(text: string, expectedRecoveryPoint: string): ManifestParseResult {
  let raw: any;
  try {
    raw = JSON.parse(text);
  } catch {
    return { manifest: null, reason: 'manifest is not valid JSON' };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { manifest: null, reason: 'manifest is not an object' };
  }
  if (raw.format_version !== MANIFEST_FORMAT_VERSION) {
    return { manifest: null, reason: 'unsupported manifest format version' };
  }
  if (raw.recovery_point !== expectedRecoveryPoint) {
    return { manifest: null, reason: 'recovery point does not match its prefix' };
  }
  if (typeof raw.release !== 'string' || !RELEASE.test(raw.release)) {
    return { manifest: null, reason: 'release is not a version or unreleased' };
  }
  if (!isNonNegativeInteger(raw.postgres?.server_major) || !isNonNegativeInteger(raw.postgres?.client_major)) {
    return { manifest: null, reason: 'PostgreSQL versions are missing' };
  }
  if (
    raw.archive?.name !== ARCHIVE_NAME ||
    !isNonNegativeInteger(raw.archive?.size) ||
    typeof raw.archive?.sha256 !== 'string' ||
    !SHA256_HEX.test(raw.archive.sha256)
  ) {
    return { manifest: null, reason: 'archive description is invalid' };
  }
  if (typeof raw.age_recipient_fingerprint !== 'string' || !SHA256_HEX.test(raw.age_recipient_fingerprint)) {
    return { manifest: null, reason: 'age recipient fingerprint is invalid' };
  }
  const checks = raw.checks;
  if (
    !checks ||
    checks.uploads_references !== 'passed' ||
    checks.dump_readable !== 'passed' ||
    checks.application_role_in_globals !== 'passed' ||
    checks.decryption !== 'not verified'
  ) {
    return { manifest: null, reason: 'check results are invalid' };
  }
  return { manifest: raw as BackupManifest, reason: null };
}

/** The instant a valid recovery point names. Callers check the format first with isRecoveryPoint. */
export function recoveryPointTime(recoveryPoint: string): Date {
  const r = recoveryPoint;
  return new Date(
    `${r.slice(0, 4)}-${r.slice(4, 6)}-${r.slice(6, 8)}T${r.slice(9, 11)}:${r.slice(11, 13)}:${r.slice(13, 15)}.${r.slice(15, 18)}Z`,
  );
}
