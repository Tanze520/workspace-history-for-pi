import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { closeSync, constants as F, lstatSync, openSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { publishActivity } from "./activity-ledger.ts";
import { errno, optional, StoreFiles } from "./store-fs.ts";
import { reserveSpace } from "./store-limits.ts";
import { decode, SHA } from "./store-records.ts";

/* Node >=22.19 ships SQLite. BEGIN EXCLUSIVE on a private empty file gives us an OS lock
 * with process-death release, no PID/mtime guesses and no stale-lock unlink race. No SQL
 * data, journal or sidecar is written. Never open/close other fds to a held lock inode:
 * on POSIX that could release this process's advisory locks. All creation/close below is
 * synchronous for this reason. Permanent lock names must never be replaced or unlinked. */
function lockIdentity(file: string): string {
  // Check the lock file and SQLite sidecars, not the owner's identity or mode bits.
  const st = lstatSync(file, { bigint: true });
  if (!st.isFile() || st.nlink !== 1n || st.size !== 0n) throw new Error(`Unsafe store lock: ${file}`);
  for (const suffix of ["-journal", "-wal", "-shm"]) {
    if (lstatSync(file + suffix, { throwIfNoEntry: false })) throw new Error(`Unexpected store lock sidecar: ${file}${suffix}`);
  }
  return `${st.dev}:${st.ino}`;
}

class Busy extends Error {}
interface Guard { id: string; release(): void }
function acquire(file: string, create: boolean): Guard {
  if (create && !lstatSync(file, { throwIfNoEntry: false })) {
    try { closeSync(openSync(file, F.O_CREAT | F.O_EXCL | F.O_WRONLY | (F.O_NOFOLLOW ?? 0), 0o600)); }
    catch (e) { if (!errno(e, "EEXIST")) throw e; }
  }
  const id = lockIdentity(file);
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE");
    if (lockIdentity(file) !== id) throw new Error(`Store lock changed: ${file}`);
    return { id, release: () => db.close() };
  } catch (e) {
    db.close();
    if ([5, 6].includes((e as { errcode: number }).errcode)) throw new Busy(`Store lock busy: ${file}`);
    throw e;
  }
}

const queues = new Map<string, Promise<void>>();
/** Local FIFO; bounded async retry across processes. Never block Node's event loop on another callback. */
export async function metadata<T>(files: StoreFiles, fn: () => Promise<T>): Promise<T> {
  const key = files.root;
  const previous = queues.get(key);
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  queues.set(key, current);
  try {
    if (previous) await previous;
    await files.directory(key, true);
    const until = performance.now() + 5000;
    let guard: Guard;
    for (;;) {
      try { guard = acquire(path.join(key, "metadata.lock"), true); break; }
      catch (e) { if (!(e instanceof Busy) || performance.now() >= until) throw e; await delay(12 + Math.random() * 16); }
    }
    try { return await fn(); } finally { guard.release(); }
  } finally { release(); if (queues.get(key) === current) queues.delete(key); }
}

interface WriteContext { files: StoreFiles; active: boolean; legacy: Map<string, string>; child?: Promise<unknown> }
const writes = new AsyncLocalStorage<WriteContext>();
export function writeContext(files: StoreFiles): WriteContext | undefined {
  const ctx = writes.getStore();
  // Another session on the same async chain must not inherit the writer's admission.
  return ctx?.active && ctx.files === files ? ctx : undefined;
}

async function inFrame<T>(ctx: WriteContext, fn: () => Promise<T>): Promise<T> {
  try { return await writes.run(ctx, fn); }
  finally {
    ctx.active = false;
    if (ctx.child) await Promise.allSettled([ctx.child]); // do not unlock around admitted unawaited work
  }
}

export async function workspaceWrite<T>(files: StoreFiles, fn: () => Promise<T>, onContention?: () => T): Promise<T> {
  const parent = writeContext(files);
  if (parent) {
    // A child may re-enter, but concurrent siblings are not one sequential transaction.
    if (parent.child) throw new Busy(`Workspace write lock busy in another async branch: ${files.root}`);
    const frame: WriteContext = { files, active: true, legacy: parent.legacy };
    const task = Promise.resolve().then(() => inFrame(frame, fn));
    parent.child = task;
    try { return await task; } finally { delete parent.child; }
  }
  await files.directory(files.root);
  let guard: Guard;
  try { guard = acquire(path.join(files.root, "workspace.lock"), true); }
  catch (error) {
    // Never translate a busy lease, metadata lock or nested operation into a skip.
    if (error instanceof Busy && onContention) return onContention();
    throw error;
  }
  try { return await inFrame({ files, active: true, legacy: new Map() }, fn); }
  finally { guard.release(); }
}

// Even a full list fits comfortably within the existing small metadata read limit.
const MAX_ACTIVITY = 4096;
interface Lease { version: 1; status: "open" | "closed"; token: string; guard: string; at: number; activity?: string[] }
const leaseFile = (dir: string) => path.join(dir, "lease.json");
const guardFile = (dir: string) => path.join(dir, "lease.lock");

/** null means an unmanaged legacy session; unknown, damaged or dangling leases are NOT null. */
export async function inspectLease(files: StoreFiles, dir: string): Promise<Lease | null> {
  await files.directory(dir);
  const data = await optional(() => files.read(leaseFile(dir)));
  const id = await optional(async () => lockIdentity(guardFile(dir)));
  if (!data && !id) return null;
  if (!data) throw new Error(`Incomplete session lease: ${dir}; use recoverSessionLease()`);
  let lease: Lease;
  try { lease = JSON.parse(decode(data)); }
  catch { throw new Error(`Invalid session lease: ${dir}`); }
  if (!lease || lease.version !== 1 || !["open", "closed"].includes(lease.status) || typeof lease.token !== "string" ||
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(lease.token) || !id || lease.guard !== id || !Number.isSafeInteger(lease.at)) {
    throw new Error(`Invalid session lease: ${dir}`);
  }
  const hashes = lease.activity;
  if (hashes !== undefined && (lease.status !== "open" || !Array.isArray(hashes) || hashes.length > MAX_ACTIVITY ||
    hashes.some(h => typeof h !== "string" || !SHA.test(h)) || new Set(hashes).size !== hashes.length)) {
    throw new Error(`Invalid session lease activity: ${dir}`);
  }
  return lease;
}

// Publish before removing any open marker, including on close and crash recovery.
async function finishActivity(files: StoreFiles, dir: string, hashes?: string[]): Promise<void> {
  if (hashes?.length) await publishActivity(files, path.basename(dir), hashes, "finish");
}

/** Call only under metadata(), which excludes lease admission, cleanup, publishing and GC. */
export class SessionLease {
  // Keep the original marker free of activity so close and clear always drop the entire list.
  private held?: { guard: Guard; lease: Lease; activity?: string[] };
  get isOpen(): boolean { return !!this.held; }
  get hasActivity(): boolean { return !!this.held?.activity?.length; }
  async assert(files: StoreFiles, dir: string): Promise<void> {
    if (!this.held) throw new Error(`Session lease not open: ${dir}`);
    const current = await inspectLease(files, dir);
    if (current?.status !== "open" || current.token !== this.held.lease.token || current.guard !== this.held.guard.id) {
      throw new Error(`Session lease changed: ${dir}`);
    }
    this.held.activity = current.activity;
  }
  /** Store.owned has refreshed the list under this same metadata lock. */
  async track(files: StoreFiles, dir: string, digest: string): Promise<void> {
    const held = this.held;
    if (!held || typeof digest !== "string" || !SHA.test(digest)) throw new Error(`Invalid session lease activity: ${dir}`);
    const hashes = held.activity ?? [];
    const tracked = hashes.includes(digest);
    if (!tracked && hashes.length >= MAX_ACTIVITY) throw new Error(`Session file activity limit exceeded (${MAX_ACTIVITY})`);
    // Publish first: a failed lease write may leave a conservative veto, never an untracked grant.
    await publishActivity(files, path.basename(dir), [digest], "track");
    if (tracked) return;
    const activity = [...hashes, digest];
    const data = JSON.stringify({ ...held.lease, activity });
    await reserveSpace(files.root, Buffer.byteLength(data));
    // A failed sync or accounting update may follow a successful rename. Do not skip clear.
    held.activity = activity;
    await files.replace(leaseFile(dir), data);
  }
  async clearActivity(files: StoreFiles, dir: string): Promise<void> {
    const held = this.held;
    if (!held?.activity?.length) return;
    await finishActivity(files, dir, held.activity);
    await files.replaceManagement(leaseFile(dir), JSON.stringify(held.lease));
    delete held.activity;
  }
  async open(files: StoreFiles, dir: string): Promise<void> {
    if (this.held) return this.assert(files, dir);
    const previous = await inspectLease(files, dir);
    if (previous?.status === "open") throw new Error(`Session lease active or interrupted: ${dir}; use recoverSessionLease() after exit`);
    const guard = acquire(guardFile(dir), !previous);
    try {
      const lease: Lease = { version: 1, status: "open", token: randomUUID(), guard: guard.id, at: Date.now() };
      await files.replace(leaseFile(dir), JSON.stringify(lease));
      this.held = { guard, lease };
    } catch (e) { guard.release(); throw e; }
  }
  async close(files: StoreFiles, dir: string): Promise<void> {
    if (!this.held) return;
    try {
      await this.assert(files, dir);
      await finishActivity(files, dir, this.held.activity);
      await files.replaceManagement(leaseFile(dir), JSON.stringify({ ...this.held.lease, status: "closed", at: Date.now() }));
    } finally { this.held.guard.release(); this.held = undefined; }
  }
}

/** Explicit abandonment of unpublished in-memory refs. An OS lock, not age, proves the writer is gone. */
export async function recoverLease(files: StoreFiles, dir: string): Promise<void> {
  await files.directory(dir);
  const data = await optional(() => files.read(leaseFile(dir)));
  // A bare valid guard is possible if the very first open died before publishing its record.
  const previous = data ? await inspectLease(files, dir) : null;
  const guard = acquire(guardFile(dir), false);
  try {
    if (previous?.status === "closed") return;
    await finishActivity(files, dir, previous?.activity);
    const lease: Lease = { version: 1, status: "closed", token: randomUUID(), guard: guard.id, at: Date.now() };
    await files.replaceManagement(leaseFile(dir), JSON.stringify(lease));
  } finally { guard.release(); }
}

/** Independent verification even if a closed marker was written just before a process died. */
export function assertIdleGuard(dir: string): void { acquire(guardFile(dir), false).release(); }
