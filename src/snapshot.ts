import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

/** Files bigger than this are not snapshotted: undo is for source files, not build artefacts. */
export const MAX_SNAPSHOT_BYTES = 10 * 1024 * 1024;

/**
 * What a file looked like at one moment:
 * - `{ kind: 'file', hash }`: its bytes are in the object store under that hash
 * - `{ kind: 'absent' }`: there was no file, so undo means delete it
 * - `{ kind: 'skipped', reason }`: it existed but was not stored (too big, not a regular file, outside the project)
 */
export type FileState =
  | { kind: 'file'; hash: string; size: number }
  | { kind: 'absent' }
  | { kind: 'skipped'; reason: string };

export function objectPath(storeDir: string, hash: string): string {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('not a sha256 hash');
  return join(storeDir, 'objects', hash.slice(0, 2), hash.slice(2));
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel) && rel.split(sep)[0] !== '..');
}

/**
 * Where a path the agent named really lives, if it is inside the project.
 *
 * The agent can name any path, and a symlink inside the project can point anywhere. Both the project
 * and the nearest existing ancestor of the target are resolved with realpath, so `./link/../../etc`
 * or a symlinked folder leading out of the project is caught. The store folder itself is refused, so
 * an agent edit can never overwrite a snapshot.
 */
export function resolveInProject(projectDir: string, filePath: string, storeDir: string): string | undefined {
  const root = realpathSync(projectDir);
  const abs = resolve(root, filePath);
  let existing = abs;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) return undefined;
    rest.unshift(basename(existing));
    existing = parent;
  }
  const real = join(realpathSync(existing), ...rest);
  if (!isInside(root, real)) return undefined;
  if (isInside(resolve(root, relative(projectDir, storeDir)), real)) return undefined;
  return real;
}

/**
 * The store must be a real folder inside the project. If something replaced it with a symlink to
 * elsewhere, writing snapshots would write outside the project, so it is refused.
 */
export function storeIsSafe(projectDir: string, storeDir: string): boolean {
  if (!existsSync(storeDir)) return true;
  return isInside(realpathSync(projectDir), realpathSync(storeDir));
}

/**
 * Stores the current bytes of a file and says how to get them back. Content-addressed, so a file that
 * goes back and forth between two versions costs two objects, however many edits there are.
 */
export function captureFile(projectDir: string, filePath: string, storeDir: string): FileState {
  const real = resolveInProject(projectDir, filePath, storeDir);
  if (!real) return { kind: 'skipped', reason: 'outside the project' };
  let fd: number;
  try {
    // O_NOFOLLOW where the platform has it: the last path part must not be swapped for a symlink
    // between the check above and this open.
    fd = openSync(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { kind: 'absent' };
    return { kind: 'skipped', reason: `cannot read (${code ?? 'error'})` };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { kind: 'skipped', reason: 'not a regular file' };
    if (st.size > MAX_SNAPSHOT_BYTES) return { kind: 'skipped', reason: 'larger than 10 MB' };
    const buf = Buffer.alloc(st.size);
    let read = 0;
    while (read < st.size) {
      const n = readSync(fd, buf, read, st.size - read, read);
      if (n === 0) break;
      read += n;
    }
    const bytes = buf.subarray(0, read);
    const hash = createHash('sha256').update(bytes).digest('hex');
    const obj = objectPath(storeDir, hash);
    if (!existsSync(obj)) {
      mkdirSync(dirname(obj), { recursive: true, mode: 0o700 });
      // wx: never overwrite an object; if two hooks race, the first write wins and the bytes are the same.
      try { writeFileSync(obj, bytes, { mode: 0o600, flag: 'wx' }); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
    }
    return { kind: 'file', hash, size: bytes.length };
  } finally {
    closeSync(fd);
  }
}

/** Reads a stored object back, checking its hash so a damaged store is reported, not restored. */
export function readObject(storeDir: string, hash: string): Buffer {
  const bytes = readFileSync(objectPath(storeDir, hash));
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== hash) throw new Error(`snapshot ${hash.slice(0, 12)} is damaged`);
  return bytes;
}
