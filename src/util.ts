import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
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

/** 按 NUL 切分（git -z 输出），去掉末尾空段 */
export function splitNul(buf: Buffer): string[] {
  if (buf.length === 0) return [];
  const parts = buf.toString("utf8").split("\x00");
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
 * 把相对路径安全地拼到 root 下。拒绝绝对路径、`..`、空段、`.git` 段。
 * 返回 null 表示不安全。
 */
export function safeJoin(root: string, rel: string): string | null {
  if (!rel || rel.includes("\x00")) return null;
  if (path.isAbsolute(rel) || /^[A-Za-z]:[\\/]/.test(rel)) return null;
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

/** 临时文件 + rename，同一目录内原子替换 */
export async function atomicWrite(abs: string, data: Buffer, mode?: number): Promise<void> {
  await mkdirp(path.dirname(abs));
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.wsfp-tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
  await fs.writeFile(tmp, data, { mode: mode === undefined ? 0o644 : mode });
  if (mode !== undefined) await fs.chmod(tmp, mode);
  await fs.rename(tmp, abs);
}

export type ReadContent =
  | { kind: "file"; data: Buffer; mode: number }
  | { kind: "symlink"; target: string }
  | { kind: "absent" };

function isAbsentFsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

export async function readContent(abs: string): Promise<ReadContent> {
  let st;
  try {
    st = await fs.lstat(abs);
  } catch (error) {
    if (isAbsentFsError(error)) return { kind: "absent" };
    // Node 的 fs 错误保留 code/path；EACCES、EIO 等必须交给调用者处理。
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
  // 快照格式只表示普通文件和符号链接；目录由路径隐含，其它特殊文件不采集。
  if (!st.isFile()) return { kind: "absent" };
  try {
    const data = await fs.readFile(abs);
    return { kind: "file", data, mode: st.mode & 0o7777 };
  } catch (error) {
    if (isAbsentFsError(error)) return { kind: "absent" };
    throw error;
  }
}

export function deflate(data: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zlib.deflate(data, (err, out) => (err ? reject(err) : resolve(out)));
  });
}

export function inflate(data: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    zlib.inflate(data, (err, out) => (err ? reject(err) : resolve(out)));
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

/** 简单的异步互斥锁（串行化写操作） */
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

/** 并发上限 */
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

/** 单个码点的终端显示宽度：CJK / 全角 / emoji 记 2，组合记号与零宽字符记 0，其它 1 */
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

/** 按可视宽度折行（不处理 ANSI；调用方先折行再着色） */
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
