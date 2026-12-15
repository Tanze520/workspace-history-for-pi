import { createHash, randomBytes } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import type { Content } from "./types.ts";

export function sha256(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function contentHash(content: Content | undefined): string | null {
  return content ? content.sha256 : null;
}

export function sameContent(a: Content | undefined, b: Content | undefined): boolean {
  return contentHash(a) === contentHash(b);
}

export function isBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/** Decode NUL-separated Git output strictly and drop only the trailing empty field. */
export function splitNul(buf: Buffer): string[] {
  if (buf.length === 0) return [];
  // A lossy replacement character must never be used as a restore path.
  const parts = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf).split("\x00");
  if (parts.length && parts[parts.length - 1] === "") parts.pop();
  return parts;
}

export async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function realpathSafe(p: string): Promise<string> {
  try {
    return await fs.realpath(p);
  } catch {
    return path.resolve(p);
  }
}

export function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

/**
 * Reject absolute paths, traversal and .git components by returning null.
 * This is a lexical check; callers must also validate filesystem ancestors.
 */
export function safeJoin(root: string, rel: string): string | null {
  if (!rel || rel.includes("\x00")) return null;
  if (path.isAbsolute(rel) || path.win32.isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.includes("\\")) return null;
  const segs = rel.split("/");
  for (const seg of segs) {
    if (seg === "" || seg === "." || seg === "..") return null;
    if (seg.toLowerCase() === ".git") return null;
  }
  const abs = path.resolve(root, ...segs);
  const rootAbs = path.resolve(root);
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) return null;
  return abs;
}

export async function mkdirp(p: string): Promise<void> {
  await fs.mkdir(p, { recursive: true });
}

/** Stage and sync a temporary file in the destination directory before renaming it into place. */
export async function atomicWrite(abs: string, data: Buffer, mode?: number): Promise<void> {
  await mkdirp(path.dirname(abs));
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.wsfp-tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  const h = await fs.open(tmp, "wx", 0o600);
  let published = false;
  try {
    try {
      await h.writeFile(data);
      if (mode !== undefined) await h.chmod(mode);
      await h.sync();
    } finally { await h.close(); }
    await fs.rename(tmp, abs);
    published = true;
    if (process.platform !== "win32") {
      const dir = await fs.open(path.dirname(abs), constants.O_RDONLY);
      try { await dir.sync(); } finally { await dir.close(); }
    }
  } finally { if (!published) await fs.rm(tmp, { force: true }); }
}

export type ReadContent =
  | { kind: "file"; data: Buffer; mode: number }
  | { kind: "symlink"; target: string }
  | { kind: "absent" };

function isAbsentFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export async function readContent(abs: string, maxBytes = 128 * 2 ** 20): Promise<ReadContent> {
  let st;
  try {
    st = await fs.lstat(abs);
  } catch (error) {
    if (isAbsentFsError(error)) return { kind: "absent" };
    // Treat only ENOENT and ENOTDIR as absence. Preserve other errors for the caller.
    throw error;
  }
  if (st.isSymbolicLink()) {
    try {
      const target = await fs.readlink(abs);
      return { kind: "symlink", target };
    } catch (error) {
      if (isAbsentFsError(error)) return { kind: "absent" };
      throw error;
    }
  }
  if (!st.isFile()) throw new Error(`Not a regular file or symlink: ${abs}`);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || st.size > maxBytes) throw new Error(`File exceeds read budget: ${abs}`);
  const h = await fs.open(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const start = await h.stat();
    if (!start.isFile() || start.ino !== st.ino || start.dev !== st.dev || start.size > maxBytes) throw new Error(`File changed or exceeds read budget: ${abs}`);
    const data = Buffer.allocUnsafe(start.size);
    for (let pos = 0; pos < data.length;) {
      const { bytesRead } = await h.read(data, pos, Math.min(256 * 1024, data.length - pos), pos);
      if (!bytesRead) throw new Error(`File changed while reading: ${abs}`);
      pos += bytesRead;
    }
    const end = await h.stat();
    if (end.size !== start.size || end.ctimeMs !== start.ctimeMs || end.mtimeMs !== start.mtimeMs) throw new Error(`File changed while reading: ${abs}`);
    return { kind: "file", data, mode: start.mode & 0o7777 };
  } finally { await h.close(); }
}

export function deflate(data: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zlib.deflate(data, (err, out) => (err ? reject(err) : resolve(out)));
  });
}

export function inflate(data: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zlib.inflate(data, { maxOutputLength: 128 * 2 ** 20 }, (err, out) => (err ? reject(err) : resolve(out)));
  });
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function randomId(): string {
  return randomBytes(6).toString("hex");
}

export function normalizePrompt(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export function truncateText(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Serialize asynchronous operations without letting a rejected task stall the queue. */
export class Mutex {
  private chain: Promise<void> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }
}

/** Limit concurrent workers while preserving input order in the results. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Math.max(1, Math.min(limit, items.length));
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

/** Estimate terminal columns for one code point, not an entire grapheme cluster. */
export function charWidth(cp: number): number {
  if (cp === 0 || (cp >= 0x0300 && cp <= 0x036f) || (cp >= 0x200b && cp <= 0x200f) || cp === 0xfeff) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) w += charWidth(ch.codePointAt(0) ?? 0);
  return w;
}

/** Wrap unstyled text by estimated display width. Apply terminal styles after wrapping. */
export function wrapPlain(line: string, width: number): string[] {
  if (width <= 0) return [line];
  const rows: string[] = [];
  let row = "";
  let rowWidth = 0;
  for (const ch of line) {
    const w = charWidth(ch.codePointAt(0) ?? 0);
    if (rowWidth + w > width) {
      rows.push(row);
      row = "";
      rowWidth = 0;
    }
    row += ch;
    rowWidth += w;
  }
  if (row) rows.push(row);
  return rows;
}

export function truncateWidth(line: string, width: number): string {
  if (width <= 0) return "";
  let out = "";
  let w = 0;
  for (const ch of line) {
    const cw = charWidth(ch.codePointAt(0) ?? 0);
    if (w + cw > width - 1) return out + "…";
    out += ch;
    w += cw;
  }
  return out;
}
