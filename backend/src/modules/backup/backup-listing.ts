import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ARCHIVE_NAME,
  isRecoveryPoint,
  MANIFEST_NAME,
  parseManifest,
  PUBLISHING_MARKER,
} from './backup-manifest';
import { readText } from './backup-storage';
import {
  BackupListItem,
  BackupStorageUnavailableError,
  MalformedBackupItem,
} from './backup.types';

/** Read through the object: ESM named imports of built-ins are snapshots, so tests can intercept these calls. */
const fsp = fs.promises;

export interface StorageListing {
  /** Complete Backups: manifest parses and the archive size matches it. Newest first. */
  backups: BackupListItem[];
  /** Directories with a manifest that cannot be trusted. Never counted as missing, and never deleted here. */
  malformed: MalformedBackupItem[];
}

/**
 * Reads Backup storage and classifies each recovery-point directory (#2111). A directory counts only when its
 * manifest parses and its archive exists with the manifest's size. A directory with no manifest is an incomplete
 * attempt and is never listed. Storage that cannot be read is BackupStorageUnavailableError, never an empty list.
 */
export async function listStoredBackups(root: string): Promise<StorageListing> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    throw new BackupStorageUnavailableError();
  }
  const names = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort()
    .reverse();

  const backups: BackupListItem[] = [];
  const malformed: MalformedBackupItem[] = [];
  for (const name of names) {
    const dir = path.join(root, name);
    // An unfinished publication is never listed, even with a manifest, and nothing here may read it as a Backup (#2106).
    // Anything other than a confirmed absence of the marker counts as present.
    if ((await entryState(path.join(dir, PUBLISHING_MARKER))) !== 'missing')
      continue;
    const manifestPath = path.join(dir, MANIFEST_NAME);
    const manifestState = await entryState(manifestPath);
    if (manifestState === 'missing') continue; // incomplete attempt: never listed
    if (manifestState === 'unreadable') {
      malformed.push({
        recoveryPoint: name,
        reason: 'manifest could not be read',
      });
      continue;
    }
    if (!isRecoveryPoint(name)) {
      malformed.push({
        recoveryPoint: name,
        reason: 'directory name is not a recovery point',
      });
      continue;
    }

    const parsed = parseManifest(await readText(manifestPath), name);
    if (!parsed.manifest) {
      malformed.push({
        recoveryPoint: name,
        reason: parsed.reason ?? 'manifest is invalid',
      });
      continue;
    }
    const manifest = parsed.manifest;
    const archive = await fsp
      .stat(path.join(dir, ARCHIVE_NAME))
      .catch(() => null);
    if (!archive?.isFile()) {
      malformed.push({
        recoveryPoint: name,
        reason: `${ARCHIVE_NAME} is missing`,
      });
      continue;
    }
    if (archive.size !== manifest.archive.size) {
      malformed.push({
        recoveryPoint: name,
        reason: 'archive size does not match the manifest',
      });
      continue;
    }
    backups.push({
      recoveryPoint: name,
      release: manifest.release,
      archiveSize: archive.size,
      postgres: {
        serverMajor: manifest.postgres.server_major,
        clientMajor: manifest.postgres.client_major,
      },
      checks: {
        uploadsReferences: manifest.checks.uploads_references,
        dumpReadable: manifest.checks.dump_readable,
        applicationRoleInGlobals: manifest.checks.application_role_in_globals,
      },
    });
  }
  return { backups, malformed };
}

/** Whether a path exists as a regular file. Any error other than absence is `unreadable`, never `missing`. */
async function entryState(
  filePath: string,
): Promise<'present' | 'missing' | 'unreadable'> {
  try {
    const entry = await fsp.lstat(filePath);
    return entry.isFile() ? 'present' : 'unreadable';
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
      ? 'missing'
      : 'unreadable';
  }
}
