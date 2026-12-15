import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants as F, lstatSync, openSync, promises as fs, type BigIntStats, type Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { STORE_LIMITS, within } from "./store-limits.ts";
import { parseJournal } from "./store-records.ts";
import { sha256 } from "./util.ts";

export function errno(e: unknown, code: string): boolean {
  return (e as NodeJS.ErrnoException | null)?.code === code;
}

export async function optional<T>(fn: () => Promise<T>): Promise<T | null> {
  try { return await fn(); } catch (e) { if (errno(e, "ENOENT")) return null; throw e; }
}

export function inside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return !!rel && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function sessionName(id: string): void {
  // One portable component, including on Windows (no ADS, DOS devices or trailing dot).
  if (!/^[\w-][\w.-]{0,159}$/.test(id) || id.endsWith(".") || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(id)) {
    throw new Error(`Invalid session id: ${id}`);
  }
}

/**
 * Accept existing permissions in shared workspaces, but require a regular file with exactly one link.
 * The descriptor checks below also guard against a path changing between lstat and open.
 */
function regular(st: Stats, file: string): void {
  if (!st.isFile() || st.nlink !== 1) throw new Error(`Unsafe state file (link or non-regular): ${file}`);
}

/** Tighten store permissions when permitted. A shared workspace may deny chmod even when I/O is allowed. */
async function tighten(h: FileHandle, mode: number): Promise<void> {
  try { await h.chmod(mode); } catch (e) { if (!errno(e, "EPERM") && !errno(e, "EACCES")) throw e; }
}

export const TEMP_NAME = /^\.wsfp-tmp-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const NOFOLLOW = F.O_NOFOLLOW ?? 0;

// A separate namespace from replacement temps: even a partial, unpublished stage
// can be recognized by GC. Bind the nonce and intended digest to this session.
function journalStage(dir: string, nonce: string, digest: string): string {
  const tag = sha256(`wsfp-journal-v1:${path.basename(dir)}:${nonce}:${digest}`).slice(0, 32);
  return path.join(dir, `.wsfp-journal-${nonce}-${digest}-${tag}`);
}

function stageDigest(file: string): string | undefined {
  const m = /^\.wsfp-journal-([0-9a-f]{32})-([0-9a-f]{64})-[0-9a-f]{32}$/.exec(path.basename(file));
  if (m && file === journalStage(path.dirname(file), m[1], m[2])) return m[2];
}

function journalInode(st: BigIntStats, expected: BigIntStats, links: bigint): boolean {
  return st.isFile() && st.nlink === links && st.ino !== 0n && st.dev === expected.dev && st.ino === expected.ino;
}

function checkJournal(st: BigIntStats, expected: BigIntStats, links: bigint, file: string): void {
  // Link and unlink change ctime but not mtime.
  if (!journalInode(st, expected, links) || st.size !== expected.size || st.mtimeNs !== expected.mtimeNs ||
      (links === expected.nlink && st.ctimeNs !== expected.ctimeNs)) throw new Error(`Unsafe or changed journal file: ${file}`);
}

/** Only for the private store. Never follow a state link, chmod a hard link, or hide an I/O error. */
export class StoreFiles {
  readonly root: string;
  readonly workspace?: string;
  private readonly stateLimit?: number;
  private readonly usagePath: string;
  private static readonly accountingReserve = 1024;
  constructor(root: string, workspace?: string, stateLimit?: number) {
    this.root = path.resolve(root);
    this.workspace = workspace === undefined ? undefined : path.resolve(workspace);
    if (stateLimit !== undefined && (!Number.isSafeInteger(stateLimit) || stateLimit <= 0)) throw new Error("Invalid maxStateBytes");
    this.stateLimit = stateLimit;
    this.usagePath = path.join(this.root, "state-usage.json");
    if (this.root === path.parse(this.root).root || (this.workspace && !inside(this.workspace, this.root))) {
      throw new Error(`State directory must be strictly inside workspace: ${this.root}`);
    }
  }

  private stateChecksum(bytes: number): string { return sha256(`wsfp-state-bytes-v1:${bytes}`); }

  /** Separate from metadata/workspace locks: config and Git-intent writers share this lock too. */
  private async withAccountingLock<T>(fn: () => Promise<T>): Promise<T> {
    await this.directory(this.root, true);
    const file = path.join(this.root, "accounting.lock");
    if (!lstatSync(file, { throwIfNoEntry: false })) {
      try { closeSync(openSync(file, F.O_CREAT | F.O_EXCL | F.O_WRONLY | NOFOLLOW, 0o600)); }
      catch (error) { if (!errno(error, "EEXIST")) throw error; }
    }
    const identity = () => {
      const st = lstatSync(file);
      regular(st, file);
      if (st.size !== 0) throw new Error("Unsafe accounting lock");
      return `${st.dev}:${st.ino}`;
    };
    const id = identity();
    const until = performance.now() + 5000;
    for (;;) {
      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(file);
        db.exec("PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE");
        if (identity() !== id) throw new Error("Accounting lock changed");
        const result = await fn();
        const open = db;
        db = undefined;
        open.close();
        return result;
      } catch (error) {
        db?.close();
        const busy = [5, 6].includes((error as { errcode?: number }).errcode ?? -1);
        if (!busy || performance.now() >= until) throw error;
        await delay(12 + Math.random() * 16);
      }
    }
  }

  private async inventoryState(): Promise<number> {
    let bytes = StoreFiles.accountingReserve;
    const walk = async (dir: string): Promise<void> => {
      await this.directory(dir);
      for (const name of await fs.readdir(dir)) {
        const file = path.join(dir, name);
        if (file === this.usagePath) continue;
        const st = await fs.lstat(file);
        if (st.isDirectory()) await walk(file);
        else { regular(st, file); bytes += st.size; }
      }
    };
    await walk(this.root);
    return bytes;
  }

  private async readStateUsage(): Promise<number | null> {
    if (this.stateLimit === undefined) return null;
    const raw = await optional(() => this.read(this.usagePath));
    if (!raw) return null;
    const value = JSON.parse(raw.toString("utf8"));
    if (value?.version !== 1 || !Number.isSafeInteger(value.bytes) || value.bytes < 0 || value.checksum !== this.stateChecksum(value.bytes)) {
      throw new Error("Invalid store state accounting");
    }
    return value.bytes;
  }

  private async setStateUsage(bytes: number): Promise<void> {
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error("Invalid store state byte count");
    await this.replace(this.usagePath, JSON.stringify({ version: 1, bytes, checksum: this.stateChecksum(bytes) }), false);
  }

  async stateUsage(): Promise<number> {
    return await this.readStateUsage() ?? await this.inventoryState();
  }

  private async reserveState(bytes: number): Promise<void> {
    const limit = this.stateLimit;
    if (limit === undefined || bytes === 0) return;
    await this.withAccountingLock(async () => {
      const used = await this.stateUsage();
      if (bytes > limit - used) throw new Error(`Store state quota exceeded (${used} + ${bytes} > ${limit})`);
      await this.setStateUsage(used + bytes);
    });
  }

  private async releaseState(bytes: number): Promise<void> {
    if (this.stateLimit === undefined || bytes === 0) return;
    await this.withAccountingLock(async () => {
      const used = await this.readStateUsage();
      if (used === null) return;
      if (used < StoreFiles.accountingReserve + bytes) throw new Error("Invalid store state byte count");
      await this.setStateUsage(used - bytes);
    });
  }

  /** Reconcile logical bytes only while offline maintenance holds the workspace lock. */
  async reconcileStateUsage(): Promise<void> {
    if (this.stateLimit !== undefined) await this.withAccountingLock(async () => this.setStateUsage(await this.inventoryState()));
  }

  /** Bounded management writes must be able to close leases and finish an admitted journal. */
  async replaceManagement(file: string, data: string | Buffer): Promise<void> {
    const previous = await optional(() => this.stat(file));
    await this.replace(file, data, false);
    if (this.stateLimit === undefined) return;
    await this.withAccountingLock(async () => {
      const used = await this.readStateUsage();
      if (used === null) return;
      const next = used + Buffer.byteLength(data) - (previous?.size ?? 0);
      if (next < StoreFiles.accountingReserve) throw new Error("Invalid store state byte count");
      await this.setStateUsage(next);
    });
  }

  private async checkedDir(dir: string, create: boolean, priv: boolean): Promise<void> {
    let st = await optional(() => fs.lstat(dir));
    if (!st && create) {
      try { await fs.mkdir(dir, { mode: 0o700 }); await this.syncDir(path.dirname(dir)); } catch (e) { if (!errno(e, "EEXIST")) throw e; }
      st = await fs.lstat(dir);
    }
    if (!st) { await fs.lstat(dir); throw new Error(`Missing state directory: ${dir}`); }
    if (!st.isDirectory()) throw new Error(`Unsafe state directory (link or non-directory): ${dir}`);
    if (!priv) {
      // Validate the parent path without changing permissions on directories outside the store.
      return;
    }
    if (process.platform !== "win32" && (st.mode & 0o7777) !== 0o700) {
      const h = await fs.open(dir, F.O_RDONLY | F.O_DIRECTORY | NOFOLLOW);
      try {
        const current = await h.stat();
        if (current.dev !== st.dev || current.ino !== st.ino) throw new Error(`State directory changed: ${dir}`);
        await tighten(h, 0o700);
      } finally { await h.close(); }
    }
  }

  /** Recheck the canonical workspace anchor and its parents BEFORE taking a named lock. */
  private async anchor(create: boolean): Promise<void> {
    let p = path.parse(this.root).root;
    for (const c of path.relative(p, path.dirname(this.root)).split(path.sep).filter(Boolean)) {
      p = path.join(p, c);
      await this.checkedDir(p, create && (!this.workspace || inside(this.workspace, p)), false);
    }
  }

  /** Walk before mkdir, not recursive mkdir followed by a realpath check outside the workspace. */
  async directory(dir: string, create = false): Promise<void> {
    if (dir !== this.root && !inside(this.root, dir)) throw new Error(`Outside state directory: ${dir}`);
    await this.anchor(create);
    await this.checkedDir(this.root, create, true);
    let p = this.root;
    for (const c of path.relative(p, dir).split(path.sep).filter(Boolean)) {
      p = path.join(p, c);
      await this.checkedDir(p, create, true);
    }
    if (await fs.realpath(dir) !== dir) throw new Error(`Unsafe state realpath: ${dir}`);
  }

  async stat(file: string): Promise<Stats> {
    await this.directory(path.dirname(file));
    const st = await fs.lstat(file);
    regular(st, file);
    return st;
  }

  private async handle(file: string, flags: number, create = false): Promise<FileHandle> {
    await this.directory(path.dirname(file));
    const prev = create ? null : await fs.lstat(file);
    if (prev) regular(prev, file);
    const h = await fs.open(file, flags | NOFOLLOW | (F.O_NONBLOCK ?? 0), 0o600);
    try {
      const st = await h.stat();
      regular(st, file);
      if (prev && (prev.dev !== st.dev || prev.ino !== st.ino)) throw new Error(`State file changed: ${file}`);
      if (process.platform !== "win32" && (st.mode & 0o7777) !== 0o600) await tighten(h, 0o600);
      return h;
    } catch (e) { await h.close(); throw e; }
  }

  async read(file: string, max: number = STORE_LIMITS.smallMetadata): Promise<Buffer> {
    const h = await this.handle(file, F.O_RDONLY);
    try { return await this.readHandle(h, file, max); } finally { await h.close(); }
  }

  private async readHandle(h: FileHandle, file: string, max: number): Promise<Buffer> {
    const before = await h.stat();
    const size = before.size;
    within(size, max, file); // no readFile on an oversized or concurrently growing file
    const data = Buffer.allocUnsafe(size);
    for (let pos = 0; pos < size;) {
      const { bytesRead } = await h.read(data, pos, Math.min(size - pos, 256 * 1024), pos);
      if (!bytesRead) throw new Error(`State file truncated during read: ${file}`);
      pos += bytesRead;
    }
    const after = await h.stat();
    if (after.size !== size || after.ctimeMs !== before.ctimeMs || after.mtimeMs !== before.mtimeMs) throw new Error(`State file changed during read: ${file}`);
    return data;
  }

  /** GC and dedup must not allocate another full (possibly large legacy) blob. */
  async digest(file: string): Promise<string> {
    const h = await this.handle(file, F.O_RDONLY);
    try {
      const before = await h.stat();
      const hash = createHash("sha256");
      const buf = Buffer.allocUnsafe(Math.min(before.size, 256 * 1024));
      for (let pos = 0; pos < before.size;) {
        const { bytesRead } = await h.read(buf, 0, Math.min(buf.length, before.size - pos), pos);
        if (!bytesRead) throw new Error(`Truncated object: ${file}`);
        hash.update(buf.subarray(0, bytesRead));
        pos += bytesRead;
      }
      const after = await h.stat();
      if (after.size !== before.size || after.ctimeMs !== before.ctimeMs || after.mtimeMs !== before.mtimeMs) throw new Error(`Object changed during read: ${file}`);
      return hash.digest("hex");
    } finally { await h.close(); }
  }

  async syncDir(dir: string): Promise<void> {
    // Opening a directory for fsync is unavailable on Windows.
    if (process.platform === "win32") return;
    const h = await fs.open(dir, F.O_RDONLY | F.O_DIRECTORY | NOFOLLOW);
    try { await h.sync(); } finally { await h.close(); }
  }

  private async newFile(file: string, data: string | Buffer, temporary: boolean, account = true): Promise<void> {
    if (account) await this.reserveState(Buffer.byteLength(data));
    const h = await this.handle(file, F.O_WRONLY | F.O_CREAT | F.O_EXCL, true);
    try {
      try { await h.writeFile(data); await h.sync(); } finally { await h.close(); }
      if (!temporary) await this.syncDir(path.dirname(file));
    } catch (e) {
      // Only temporary names are disposable on a write failure.
      if (temporary) await fs.unlink(file);
      throw e;
    }
  }

  create(file: string, data: string | Buffer): Promise<void> { return this.newFile(file, data, false); }

  private async verifyJournal(h: FileHandle, file: string, st: BigIntStats, digest: string): Promise<void> {
    checkJournal(await h.stat({ bigint: true }), st, st.nlink, file);
    const bytes = await this.readHandle(h, file, STORE_LIMITS.journalFile);
    parseJournal(bytes, file);
    if (sha256(bytes) !== digest) throw new Error(`Restore journal digest mismatch: ${file}`);
    checkJournal(await h.stat({ bigint: true }), st, st.nlink, file);
  }

  /** Under metadata(): the only allowed two-link state is our verified publication pair. */
  private async finishJournalLink(file: string, tmp: string, st: BigIntStats): Promise<void> {
    const dir = path.dirname(file);
    await this.directory(dir);
    await this.syncDir(dir);
    const pair = await fs.lstat(file, { bigint: true });
    checkJournal(pair, st, 2n, file);
    checkJournal(await fs.lstat(tmp, { bigint: true }), pair, 2n, tmp);
    await fs.unlink(tmp); // Both names share a single reservation.
    await this.syncDir(dir);
    checkJournal(await fs.lstat(file, { bigint: true }), pair, 1n, file);
  }

  private journalDir(file: string): string {
    const dir = path.dirname(file);
    if (path.dirname(dir) !== path.join(this.root, "sessions") || path.basename(file) !== "restore-journal.json") throw new Error(`Invalid journal path: ${file}`);
    return dir;
  }

  /** Metadata lock required: finish any interrupted publication before reporting presence. */
  async journalExists(file: string): Promise<boolean> {
    const dir = this.journalDir(file);
    const st = await optional(async () => { await this.directory(dir); return fs.lstat(file, { bigint: true }); });
    if (!st) return false;
    if (st.isFile() && st.nlink === 1n) return true;
    if (st.isFile() && st.nlink === 2n) {
      for (const name of await fs.readdir(dir)) {
        const tmp = path.join(dir, name);
        const digest = stageDigest(tmp);
        if (!digest || !journalInode(await fs.lstat(tmp, { bigint: true }), st, 2n)) continue;
        // Never chmod a hard link. Check the descriptor before reading even a byte.
        const h = await fs.open(file, F.O_RDONLY | NOFOLLOW | (F.O_NONBLOCK ?? 0));
        try { await this.verifyJournal(h, file, st, digest); } finally { await h.close(); }
        await this.finishJournalLink(file, tmp, st);
        return true;
      }
    }
    throw new Error(`Unsafe state file (link or non-regular): ${file}`);
  }

  async readJournalBytes(file: string): Promise<Buffer | null> {
    return await this.journalExists(file) ? this.read(file, STORE_LIMITS.journalFile) : null;
  }

  private async discardStage(tmp: string, owned: BigIntStats): Promise<void> {
    await this.directory(path.dirname(tmp));
    checkJournal(await fs.lstat(tmp, { bigint: true }), owned, 1n, tmp);
    await fs.unlink(tmp);
    await this.syncDir(path.dirname(tmp));
  }

  /** Only offline GC can reconcile a crashed writer's unknown reservation. */
  async journalStageCleanup(file: string): Promise<(() => Promise<void>) | null> {
    if (path.dirname(path.dirname(file)) !== path.join(this.root, "sessions") || !stageDigest(file)) return null;
    const st = await fs.lstat(file, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n) throw new Error(`Unsafe journal stage: ${file}`);
    within(Number(st.size), STORE_LIMITS.journalFile, file);
    return () => this.discardStage(file, st);
  }

  /** Publish only a complete, synced journal. link is the kernel no-replace operation. */
  async publishJournal(file: string, line: string): Promise<void> {
    const size = Buffer.byteLength(line);
    const digest = sha256(line);
    const dir = this.journalDir(file);
    const tmp = journalStage(dir, randomUUID().replaceAll("-", ""), digest);
    await this.reserveState(size);
    let h: FileHandle | undefined, owned: BigIntStats | undefined;
    let linked = false;
    try {
      h = await this.handle(tmp, F.O_RDWR | F.O_CREAT | F.O_EXCL, true);
      await h.writeFile(line);
      await h.sync();
      owned = await h.stat({ bigint: true });
      if (!owned.isFile() || owned.nlink !== 1n) throw new Error(`Unsafe journal stage: ${tmp}`);
      await this.verifyJournal(h, tmp, owned, digest);
      await h.close();
      h = undefined;
      await this.directory(dir);
      checkJournal(await fs.lstat(tmp, { bigint: true }), owned, 1n, tmp);
      await fs.link(tmp, file);
      linked = true;
      await this.finishJournalLink(file, tmp, owned);
    } catch (error) {
      try {
        if (h) {
          // Snapshot a partial write through our descriptor, not a potentially replaced path.
          try { owned ??= await h.stat({ bigint: true }); } finally { await h.close(); }
        }
        if (!linked) {
          // A failed open owns nothing. An ambiguous link must never be uncharged.
          if (owned) await this.discardStage(tmp, owned);
          await this.releaseState(size);
        }
      } catch { /* Preserve the original error and leave uncertain bytes charged for GC. */ }
      throw error;
    }
  }

  /** Publish by same-directory rename. When accounting is enabled, reserve space for the temporary copy. */
  async replace(file: string, data: string | Buffer, account = true): Promise<void> {
    const previous = await optional(() => this.stat(file)); // Reject dangling links and special files.
    const dir = path.dirname(file);
    const tmp = path.join(dir, `.wsfp-tmp-${randomUUID()}`);
    await this.newFile(tmp, data, true, account);
    try { await fs.rename(tmp, file); } catch (e) { await fs.unlink(tmp); throw e; }
    await this.syncDir(dir);
    if (account && previous) await this.releaseState(previous.size);
  }

  async append(file: string, data: string): Promise<void> {
    if (!(await optional(() => this.stat(file)))) return this.create(file, data);
    const h = await this.handle(file, F.O_WRONLY | F.O_APPEND);
    try {
      await this.reserveState(Buffer.byteLength(data));
      await h.writeFile(data); await h.sync();
    } finally { await h.close(); }
  }

  async unlink(file: string): Promise<void> {
    const previous = await this.stat(file);
    await fs.unlink(file);
    await this.syncDir(path.dirname(file));
    await this.releaseState(previous.size);
  }
}
