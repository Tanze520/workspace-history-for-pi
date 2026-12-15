import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Ref } from "./types.ts";
import { sha256 } from "./util.ts";
import { optional, sessionName, StoreFiles, TEMP_NAME } from "./store-fs.ts";
import { assertIdleGuard, inspectLease } from "./store-lock.ts";
import { reserveSpace, STORE_LIMITS, within } from "./store-limits.ts";
import { additionalRefs, decode, journalRefs, parseJournal, parseTurns, SHA, turnRefs, verifyGcTurn } from "./store-records.ts";

// All functions here run inside metadata(). No sweep during capture: a live lease pins even
// blobs whose turn is not yet published. A clean close / explicit crash recovery ends that pin.
type Pool = "object" | "log";
const usagePath = (f: StoreFiles, pool: Pool) => path.join(f.root, `${pool}-usage.json`);
const checksum = (n: number, pool: Pool) => sha256(`wsfp-${pool}-bytes-v1:${n}`);
async function setUsage(f: StoreFiles, bytes: number, pool: Pool = "object"): Promise<void> {
  if (!Number.isSafeInteger(bytes) || bytes < 0) throw new Error(`Invalid store ${pool} byte count`);
  await f.replace(usagePath(f, pool), JSON.stringify({ version: 1, bytes, checksum: checksum(bytes, pool) }));
}
async function readUsage(f: StoreFiles, pool: Pool = "object"): Promise<number | null> {
  const raw = await optional(() => f.read(usagePath(f, pool)));
  if (!raw) return null;
  const j = JSON.parse(decode(raw));
  if (j?.version !== 1 || !Number.isSafeInteger(j.bytes) || j.bytes < 0 || j.checksum !== checksum(j.bytes, pool)) throw new Error(`Invalid store ${pool} accounting`);
  return j.bytes;
}

interface ObjectEntry { name: string; file: string; bytes: number }
async function inventory(f: StoreFiles): Promise<ObjectEntry[]> {
  const root = path.join(f.root, "objects");
  await f.directory(root);
  const out: ObjectEntry[] = [];
  for (const shard of await fs.readdir(root)) {
    if (!/^[a-f0-9]{2}$/.test(shard)) throw new Error(`Invalid object shard: ${shard}`);
    const dir = path.join(root, shard);
    await f.directory(dir);
    for (const name of await fs.readdir(dir)) {
      if ((!SHA.test(name) || !name.startsWith(shard)) && !TEMP_NAME.test(name)) throw new Error(`Unexpected object: ${dir}/${name}`);
      const file = path.join(dir, name);
      out.push({ name, file, bytes: (await f.stat(file)).size });
    }
  }
  return out;
}

export async function reserveObject(f: StoreFiles, size: number, limit: number): Promise<void> {
  let used = await readUsage(f);
  if (used === null) {
    // First use/migration only, even if the initial put is denied.
    used = (await inventory(f)).reduce((n, o) => n + o.bytes, 0);
    await setUsage(f, used);
  }
  if (size > limit - used) throw new Error(`Store object quota exceeded (${used} + ${size} > ${limit}); close sessions before collectGarbage()`);
  // A crash at any later step can only OVER-count. Explicit quiescent GC reconciles it.
  await reserveSpace(f.root, size);
  await setUsage(f, used + size);
}

async function logInventory(f: StoreFiles): Promise<number> {
  let bytes = 0;
  for (const name of await sessionNames(f)) {
    const dir = path.join(f.root, "sessions", name);
    for (const n of await fs.readdir(dir)) {
      if (n === "turns.jsonl" || n === "git-actions-journal.jsonl" || /^turns-damaged-.*\.bak$/.test(n)) bytes += (await f.stat(path.join(dir, n))).size;
    }
  }
  return bytes;
}

export async function reserveLog(f: StoreFiles, size: number): Promise<void> {
  let used = await readUsage(f, "log");
  if (used === null) { used = await logInventory(f); await setUsage(f, used, "log"); }
  within(used + size, STORE_LIMITS.logPool, "shared history/action log pool");
  await reserveSpace(f.root, size);
  await setUsage(f, used + size, "log");
}

async function sessionNames(f: StoreFiles): Promise<string[]> {
  const root = path.join(f.root, "sessions");
  await f.directory(root);
  const names = await fs.readdir(root);
  for (const name of names) { sessionName(name); await f.directory(path.join(root, name)); }
  return names;
}

async function sessionRoots(f: StoreFiles, dir: string, mark: (r: Ref) => void, stages?: Array<() => Promise<void>>): Promise<void> {
  for (const name of await fs.readdir(dir)) {
    const file = path.join(dir, name);
    if (name === "lease.json" || name === "lease.lock") continue; // inspected under this lock
    if (name === "rescue") { await f.directory(file); continue; } // independent full copies, not blob refs
    if (name === "redo-retired") {
      if (!SHA.test(decode(await f.read(file, 64)))) throw new Error(`Invalid redo retirement: ${file}`);
    } else if (name === "started-at") {
      if (!Number.isFinite(Date.parse(decode(await f.read(file))))) throw new Error(`Invalid started-at: ${dir}`);
    } else if (name === "turns.jsonl") {
      const history = parseTurns(await f.read(file, STORE_LIMITS.turnsFile), file);
      if (history.tail) throw new Error(history.tail.message);
      for (const turn of history.turns) {
        verifyGcTurn(turn, path.basename(dir));
        for (const r of turnRefs(turn)) mark(r);
        additionalRefs(turn, mark);
      }
    } else if (name === "restore-journal.json") {
      const j = parseJournal(await f.read(file, STORE_LIMITS.journalFile), file);
      if (j.version !== 2 && j.version !== 3) throw new Error(`Unknown restore journal version: ${file}`);
      for (const r of journalRefs(j)) mark(r);
      additionalRefs(j, mark);
    } else if (name === "git-actions-journal.jsonl") {
      for (const line of decode(await f.read(file, STORE_LIMITS.actionsFile)).split("\n")) {
        if (!line.trim()) continue;
        const j = JSON.parse(line);
        if (!j || !["reset-soft", "checkout", "restore-index"].includes(j.kind) ||
          !["done", "refused", "failed", "skipped"].includes(j.status) || typeof j.message !== "string" ||
          typeof j.at !== "string" || typeof j.project !== "string") throw new Error(`Invalid Git action: ${file}`);
        additionalRefs(j, mark);
      }
    } else {
      const cleanup = await f.journalStageCleanup(file);
      if (cleanup) { stages?.push(cleanup); continue; }
      // Includes repair backups and other interrupted metadata writes. Never assume their refs are dead.
      throw new Error(`Unreviewed session metadata (back up and inspect offline): ${file}`);
    }
  }
}

const prunePath = (f: StoreFiles) => path.join(f.root, "prune-pending.json");
async function noGitIntent(f: StoreFiles): Promise<void> {
  // This intent may reference another session's rescue copies. Even a damaged/dangling
  // intent is a pin. Callers hold the workspace write lock through the entire deletion.
  if (await optional(() => fs.lstat(path.join(f.root, "git-intent.json")))) throw new Error("Pending or unsafe Git intent; refusing store cleanup");
}
async function noPendingPrune(f: StoreFiles): Promise<void> {
  if (await optional(() => f.stat(prunePath(f))) || (await fs.readdir(f.root)).some(n => n.startsWith(".pruning-"))) {
    throw new Error("Interrupted session cleanup; call resumeCleanup() first");
  }
}

export async function garbage(f: StoreFiles): Promise<{ removed: number; bytes: number }> {
  await noGitIntent(f);
  await noPendingPrune(f);
  await readUsage(f); // corrupted accounting is not permission to delete anything
  await readUsage(f, "log");
  const stages: Array<() => Promise<void>> = [];
  const refs = new Map<string, number>();
  const mark = (r: Ref) => {
    if (refs.has(r.sha256) && refs.get(r.sha256) !== r.size) throw new Error(`Conflicting blob sizes: ${r.sha256}`);
    refs.set(r.sha256, r.size);
  };
  for (const name of await sessionNames(f)) {
    const dir = path.join(f.root, "sessions", name);
    if ((await inspectLease(f, dir))?.status !== "closed") throw new Error(`Active, interrupted or unmanaged session; refusing GC: ${name}`);
    assertIdleGuard(dir);
    await f.journalExists(path.join(dir, "restore-journal.json")); // Finish a verified pair before listing roots.
    await sessionRoots(f, dir, mark, stages);
  }
  // Validate ALL roots and the complete object inventory before sweeping.
  await f.stateUsage(); // Do not silently replace damaged accounting during reconciliation.
  const all = await inventory(f);
  const seen = new Set<string>();
  const dead: ObjectEntry[] = [];
  let kept = 0;
  for (const o of all) {
    if (refs.has(o.name)) {
      if (o.bytes !== refs.get(o.name) || await f.digest(o.file) !== o.name) throw new Error(`Corrupt referenced object: ${o.name}`);
      seen.add(o.name);
      kept += o.bytes;
    } else dead.push(o);
  }
  if (seen.size !== refs.size) throw new Error("Missing referenced blob; refusing GC");
  const logs = await logInventory(f);
  let bytes = 0;
  for (const cleanup of stages) await cleanup();
  for (const o of dead) { await f.unlink(o.file); bytes += o.bytes; }
  // A crashed reservation may fill the quota. Reconcile before the two accounted replacements.
  await f.reconcileStateUsage();
  await setUsage(f, kept); // after durable deletions; an interruption is safe to rerun
  await setUsage(f, logs, "log");
  return { removed: dead.length, bytes };
}

interface PruneIntent { version: 1; session: string; nonce: string; inode: string }
async function directoryId(dir: string): Promise<string> {
  const s = await fs.lstat(dir, { bigint: true });
  if (!s.isDirectory()) throw new Error(`Invalid prune directory: ${dir}`);
  return `${s.dev}:${s.ino}`;
}

/** Finish only an already-detached directory identified by the durable intent. If rename never
 * happened, cancel the intent and leave the source untouched. Never rm the original session path. */
export async function resumePrune(f: StoreFiles): Promise<void> {
  await noGitIntent(f);
  const raw = await optional(() => f.read(prunePath(f)));
  if (!raw) { await noPendingPrune(f); await f.reconcileStateUsage(); return; }
  const j: PruneIntent = JSON.parse(decode(raw));
  if (j?.version !== 1 || typeof j.session !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(j.nonce) ||
    typeof j.inode !== "string" || !/^\d+:\d+$/.test(j.inode)) throw new Error("Invalid prune intent");
  sessionName(j.session);
  const name = `.pruning-${j.nonce}`;
  if ((await fs.readdir(f.root)).some(n => n.startsWith(".pruning-") && n !== name)) throw new Error("Unexpected prune directory");
  const trash = path.join(f.root, name);
  const id = await optional(() => directoryId(trash));
  if (id) {
    if (id !== j.inode) throw new Error(`Prune target changed: ${trash}`);
    await f.directory(trash);
    await fs.rm(trash, { recursive: true });
    await f.syncDir(f.root);
  }
  await f.unlink(prunePath(f));
  await f.reconcileStateUsage();
}

export async function prune(f: StoreFiles, current: string, retain: number): Promise<string[]> {
  if (!Number.isSafeInteger(retain) || retain < 1) throw new Error("Invalid retainSessions");
  await noGitIntent(f);
  await noPendingPrune(f);
  const root = path.join(f.root, "sessions");
  const candidates: Array<{ name: string; at: number }> = [];
  for (const name of await sessionNames(f)) {
    if (name === current) continue;
    const dir = path.join(root, name);
    const lease = await inspectLease(f, dir);
    if (lease?.status !== "closed" || await f.journalExists(path.join(dir, "restore-journal.json"))) continue;
    assertIdleGuard(dir);
    candidates.push({ name, at: lease.at }); // time ranks *proven closed* sessions only
  }
  const removed: string[] = [];
  const old = candidates.sort((a, b) => b.at - a.at || a.name.localeCompare(b.name)).slice(retain - 1);
  for (const c of old) await sessionRoots(f, path.join(root, c.name), () => {});
  for (const c of old) {
    const dir = path.join(root, c.name);
    const j: PruneIntent = { version: 1, session: c.name, nonce: randomUUID(), inode: await directoryId(dir) };
    const trash = path.join(f.root, `.pruning-${j.nonce}`);
    if (await optional(() => fs.lstat(trash))) throw new Error(`Prune destination exists: ${trash}`);
    await f.replace(prunePath(f), JSON.stringify(j));
    await fs.rename(dir, trash);
    await f.syncDir(root);
    await f.syncDir(f.root);
    await resumePrune(f);
    removed.push(c.name);
  }
  return removed;
}
