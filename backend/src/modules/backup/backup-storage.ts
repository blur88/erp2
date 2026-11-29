import * as fs from 'node:fs';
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
