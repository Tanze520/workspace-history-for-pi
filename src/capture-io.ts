import { constants, promises as fs, type Stats } from "node:fs";
import path from "node:path";
import { safeJoin } from "./util.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
export function exactText(bytes: Buffer): string { return utf8.decode(bytes); }

export function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException)?.code === "ENOENT"; }

export function isWithin(root: string, abs: string): boolean {
  const rel = path.relative(root, abs);
  return rel === "" || (!path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`));
}

/** Only walk directories. Never follow a symlink ancestor, even if the leaf is missing. */
export async function checkedPath(root: string, rel: string): Promise<string> {
  const abs = safeJoin(root, rel);
  if (!abs || (process.platform === "win32" && rel.includes("\\"))) throw new Error(`Unsafe capture path: ${rel}`);
  const parent = path.dirname(abs);
  try {
    if (await fs.realpath(parent) !== parent) throw new Error(`Symlink ancestor: ${abs}`);
  } catch (error) {
    if (!missing(error)) throw error;
    if (await fs.realpath(root) !== root) throw new Error(`Unsafe capture root: ${root}`);
    let dir = root;
    for (const part of path.relative(root, parent).split(path.sep)) {
      dir = path.join(dir, part);
      try {
        if (!(await fs.lstat(dir)).isDirectory()) throw new Error(`Unsafe non-directory ancestor: ${dir}`);
      } catch (e) { if (missing(e)) break; throw e; }
    }
  }
  return abs;
}

/** Compare excluded entries without opening their contents or following symlinks. */
export async function metadataFingerprint(abs: string): Promise<string> {
  const st = await fs.lstat(abs, { bigint: true });
  if (!st.isFile() && !st.isSymbolicLink()) throw new Error(`Unsupported untracked entry: ${abs}`);
  return [st.dev, st.ino, st.mode, st.size, st.mtimeNs, st.ctimeNs].join(":");
}

export async function statOrAbsent(abs: string): Promise<Stats | null> {
  try { return await fs.lstat(abs); } catch (error) { if (missing(error)) return null; throw error; }
}

function sameStat(a: Stats, b: Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

/** Reserve before allocating. Don't use readFile: st_size is not an upper bound on concurrent writers or procfs. */
export async function readRegular(abs: string, initial: Stats, reserve: (bytes: number) => void, check: () => void): Promise<Buffer> {
  if (!initial.isFile()) throw new Error(`Not a regular file: ${abs}`);
  const fd = await fs.open(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const st = await fd.stat();
    if (!sameStat(initial, st)) throw new Error(`File changed while opening: ${abs}`);
    check();
    reserve(st.size);
    const data = Buffer.allocUnsafe(st.size);
    let pos = 0;
    while (pos < st.size) {
      check();
      const { bytesRead } = await fd.read(data, pos, Math.min(65536, st.size - pos), pos);
      if (!bytesRead) throw new Error(`File shrank while reading: ${abs}`);
      pos += bytesRead;
    }
    check();
    if ((await fd.read(Buffer.allocUnsafe(1), 0, 1, pos)).bytesRead || !sameStat(st, await fd.stat()) || !sameStat(st, await fs.lstat(abs))) {
      throw new Error(`File changed or has no stable size: ${abs}`);
    }
    return data;
  } finally { await fd.close(); }
}

export async function readLink(abs: string, initial: Stats, reserve: (bytes: number) => void): Promise<Buffer> {
  // readlink is bounded by the OS; preserve bytes, refuse targets the UTF-8 restore format cannot round-trip.
  const target = await fs.readlink(abs, { encoding: "buffer" });
  reserve(target.length);
  exactText(target);
  if (!sameStat(initial, await fs.lstat(abs))) throw new Error(`Symlink changed while reading: ${abs}`);
  return target;
}
