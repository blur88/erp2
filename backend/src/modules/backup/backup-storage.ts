import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

/** Read through the object: ESM named imports of built-ins are snapshots, so tests can intercept these calls. */
const fsp = fs.promises;

/**
 * Backup storage (#2111): a persistent directory inside the ERP2 VM, bind-mounted into the backend. It is the
 * only record of which Backups exist. Each Backup is `<root>/<recovery point>/` holding the archive and the
 * manifest; `<root>/.tmp/` holds work in progress.
 */

/** Whether Backup storage can be written, with a fixed reason when it cannot. Names no paths. */
export type StorageAvailability = { available: true } | { available: false; reason: string };

/**
 * A cheap, synchronous check. The root must be a real directory (a symlink is refused, so Backups can never be
 * redirected elsewhere) that the backend user can write. Nothing is created or listed.
 */
export function storageAvailability(root: string): StorageAvailability {
  try {
    if (!fs.lstatSync(root).isDirectory()) return { available: false, reason: 'Backup storage is not a directory' };
    fs.accessSync(root, fs.constants.W_OK);
    return { available: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return {
      available: false,
      reason: code === 'ENOENT' ? 'Backup storage directory is missing' : 'Backup storage is not writable',
    };
  }
}

/** Reads a small file as text. Used for manifests only. */
export async function readText(filePath: string): Promise<string> {
  return fsp.readFile(filePath, 'utf8');
}

/** Flushes a file or directory to disk. Used before a Backup is considered stored (#2111). */
export async function fsyncPath(target: string): Promise<void> {
  const handle = await fsp.open(target, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Streams a file through SHA-256. Returns its size and digest. */
export async function hashFile(filePath: string): Promise<{ size: number; sha256: string }> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk as Buffer);
    size += (chunk as Buffer).length;
  }
  return { size, sha256: hash.digest('hex') };
}

/**
 * Plaintext staging (#2106, #2111). Unencrypted Backup contents, and the database TLS files, are written only here,
 * never under Backup storage, including `.tmp/`. The directory is private (0700), keyed by the storage root under the
 * system temporary directory, and each attempt uses its own subdirectory. The attempt removes its subdirectory when it
 * ends, and startup removes the whole staging area, so a crash leaves residue for at most one restart.
 */
export function stagingRootFor(root: string, parent: string = defaultStagingParent()): string {
  const key = createHash('sha256').update(path.resolve(root)).digest('hex').slice(0, 16);
  return path.join(parent, key);
}

/** The shared parent of every storage root's staging directory: the system temporary directory, unless a test gives one. */
export function defaultStagingParent(): string {
  return path.join(os.tmpdir(), 'erp-backup-staging');
}

/**
 * Refuses any directory that this process does not own, or that another user could read, write or enter. Plaintext
 * is only written under directories that pass this check (#2106). The shared ancestor and the per-storage directory
 * are both checked, so a directory another local user creates first cannot receive plaintext. The check is only as
 * strong as the temporary directory's own parent: the default system temporary directory is sticky, so another user
 * cannot rename the checked ancestor. A non-sticky TMPDIR must not be used for Backups.
 */
async function assertPrivateDirectory(dir: string): Promise<void> {
  const entry = await fsp.lstat(dir);
  // Ownership is checked where the platform reports it. The mode check below applies everywhere.
  const ownedHere = typeof process.getuid !== 'function' || entry.uid === process.getuid();
  if (!entry.isDirectory() || !ownedHere || (entry.mode & 0o077) !== 0) {
    throw new Error('the staging directory is not a private directory owned by this process');
  }
}

/** Creates `<staging>/<attemptId>` (0700). A symlink, or any directory that is not private, is refused. */
export async function createStagingDir(root: string, attemptId: string, parent?: string): Promise<string> {
  const base = stagingRootFor(root, parent);
  const ancestor = path.dirname(base);
  await fsp.mkdir(ancestor, { recursive: true, mode: 0o700 });
  await assertPrivateDirectory(ancestor);
  await fsp.mkdir(base, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  await assertPrivateDirectory(base);
  const dir = path.join(base, attemptId);
  await fsp.mkdir(dir, { mode: 0o700 });
  await fsp.chmod(dir, 0o700);
  return dir;
}

/** Removes the whole staging area for a storage root. Missing is nothing to clear. */
export async function clearStagingFiles(root: string, parent?: string): Promise<void> {
  await fsp.rm(stagingRootFor(root, parent), { recursive: true, force: true });
}
