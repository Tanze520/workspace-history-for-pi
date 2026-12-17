import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { activityPoint, ensureActivityLedger, peerEvidence, publishActivity } from "./activity-ledger.ts";
import { checkedPath, isWithin, statOrAbsent } from "./capture-io.ts";
import { DEFAULT_SETTINGS } from "./config.ts";
import type { GitActionResult, Ref, RestoreJournal, TurnRecord } from "./types.ts";
import { deflate, inflate, nowIso, sha256, toPosix } from "./util.ts";
import { optional, sessionName, StoreFiles } from "./store-fs.ts";
import { assertIdleGuard, inspectLease, metadata, recoverLease, SessionLease, workspaceWrite, writeContext } from "./store-lock.ts";
import { garbage, prune, reserveLog, reserveObject, resumePrune } from "./store-maintenance.ts";
import { reserveSpace, STORE_LIMITS, within } from "./store-limits.ts";
import { decode, journalRefs, parseJournal, parseTurns, SHA, turnRefs, type TurnHistory } from "./store-records.ts";

export type { TurnHistory } from "./store-records.ts";
export { STORE_LIMITS } from "./store-limits.ts";
export class FileActivityConflict extends Error {
  readonly count: number;
  constructor(count: number) {
    super(`Files active in another session: ${count}`);
    this.name = "FileActivityConflict";
    this.count = count;
  }
}

export interface StoreOptions {
  workspaceRoot?: string;
  maxStoreBytes?: number;
  maxStateBytes?: number;
  /** Runs inside metadata(), so never acquire another store lock from this callback. */
  guardCapture?: () => Promise<void>;
}

/** One private stateDir per workspace. All participants must use this protocol on a local
 * filesystem supporting SQLite locking. Never run old non-leasing writers alongside it. */
export class Store {
  readonly objectsDir: string;
  readonly sessionDir: string;
  readonly turnsPath: string;
  readonly journalPath: string;
  readonly actionsPath: string;
  readonly stateDir: string;
  readonly sessionId: string;
  private readonly files: StoreFiles;
  private readonly guardCapture: StoreOptions["guardCapture"];
  private readonly lease = new SessionLease();
  private tracking = 0;
  private readonly limit: number;
  readonly maxStateBytes: number;
  private readonly activity = new AsyncLocalStorage<{ active: boolean }>();
  private readonly pending = new Set<Promise<unknown>>();
  private closing?: Promise<void>;
  private readonly logStamp = new Map<string, string>(); // files validated/terminated by our own fsynced append

  constructor(stateDir: string, sessionId: string, options: StoreOptions = {}) {
    sessionName(sessionId);
    this.guardCapture = options.guardCapture;
    this.limit = options.maxStoreBytes ?? DEFAULT_SETTINGS.maxStoreBytes;
    this.maxStateBytes = options.maxStateBytes ?? DEFAULT_SETTINGS.maxStateBytes;
    if (!Number.isSafeInteger(this.limit) || this.limit < 0) throw new Error("Invalid maxStoreBytes");
    if (!Number.isSafeInteger(this.maxStateBytes) || this.maxStateBytes <= 0) throw new Error("Invalid maxStateBytes");
    this.files = new StoreFiles(stateDir, options.workspaceRoot, this.maxStateBytes);
    this.stateDir = this.files.root;
    this.sessionId = sessionId;
    this.objectsDir = path.join(this.stateDir, "objects");
    this.sessionDir = path.join(this.stateDir, "sessions", sessionId);
    this.turnsPath = path.join(this.sessionDir, "turns.jsonl");
    this.journalPath = path.join(this.sessionDir, "restore-journal.json");
    this.actionsPath = path.join(this.sessionDir, "git-actions-journal.jsonl");
  }

  /** Draining close admits only nested work of already-running I/O, not a new capture. */
  private run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closing && !this.activity.getStore()?.active) return Promise.reject(new Error("Store session is closing"));
    const ctx = { active: true };
    const task = this.activity.run(ctx, () => Promise.resolve().then(fn)).finally(() => {
      ctx.active = false;
      this.pending.delete(task);
    });
    this.pending.add(task);
    return task;
  }

  private owned<T>(fn: () => Promise<T>): Promise<T> {
    return this.run(() => metadata(this.files, async () => { await this.lease.assert(this.files, this.sessionDir); return fn(); }));
  }

  private blobPath(sha: string): string {
    if (typeof sha !== "string" || !SHA.test(sha)) throw new Error(`Invalid blob id: ${sha}`);
    return path.join(this.objectsDir, sha.slice(0, 2), sha);
  }

  private async base(): Promise<void> {
    const gi = path.join(this.stateDir, ".gitignore");
    const ignore = await optional(() => this.files.read(gi, 1024));
    if (!ignore) await this.files.create(gi, "*\n");
    else if (decode(ignore).trim() !== "*") throw new Error("State directory is not self-ignored");
    await this.files.directory(this.objectsDir, true);
    await this.files.directory(path.dirname(this.sessionDir), true);
  }

  /** Legacy initialization still acquires a session lease. */
  init(): Promise<void> { return this.openSession(); }

  openSession(): Promise<void> {
    return this.run(() => metadata(this.files, async () => {
      if (this.lease.isOpen) return this.lease.assert(this.files, this.sessionDir);
      await this.base();
      await ensureActivityLedger(this.files);
      await this.files.directory(this.sessionDir, true);
      await this.lease.open(this.files, this.sessionDir);
      try { await this.files.replace(path.join(this.sessionDir, "started-at"), nowIso()); }
      catch (e) { await this.lease.close(this.files, this.sessionDir); throw e; }
    }));
  }

  stateUsage(): Promise<number> { return this.run(() => this.files.stateUsage()); }

  close(): Promise<void> {
    if (this.activity.getStore()?.active) return Promise.reject(new Error("Cannot close a store from its own active operation"));
    if (this.closing) return this.closing;
    this.closing = (async () => {
      while (this.pending.size) await Promise.allSettled([...this.pending]);
      if (this.lease.isOpen) await metadata(this.files, () => this.lease.close(this.files, this.sessionDir));
    })().finally(() => { this.closing = undefined; });
    return this.closing;
  }

  private async *foreignSessions(): AsyncGenerator<string> {
    const sessions = path.dirname(this.sessionDir);
    await this.files.directory(sessions);
    for (const id of await fs.readdir(sessions)) {
      sessionName(id);
      if (id !== this.sessionId) yield path.join(sessions, id);
    }
  }

  private async assertNoForeignFileTransaction(): Promise<void> {
    for await (const dir of this.foreignSessions()) {
      await this.files.directory(dir);
      const journal = path.join(dir, "restore-journal.json");
      if (await this.files.journalExists(journal)) throw new Error(`Another session has a pending restore: ${journal}`);
    }
  }

  withWorkspaceWrite<T>(fn: () => Promise<T>): Promise<T> {
    return this.run(() => workspaceWrite(this.files, async () => {
      await metadata(this.files, async () => {
        await this.lease.assert(this.files, this.sessionDir);
        await this.assertNoForeignFileTransaction();
      });
      return fn();
    }));
  }

  private async activityDigest(absolute: string): Promise<string> {
    const root = this.files.workspace ?? path.dirname(this.stateDir);
    const rel = toPosix(path.relative(root, absolute));
    if (!path.isAbsolute(absolute) || path.resolve(absolute) !== absolute || isWithin(this.stateDir, absolute) ||
      rel.toLowerCase().split("/").includes(".repo") || /(?:^|\/)(?:\.agents|\.pi|agent)\/state(?:\/|$)/i.test(rel) ||
      await checkedPath(root, rel) !== absolute) {
      throw new Error("Unsafe file activity path");
    }
    return sha256(process.platform === "win32" ? absolute.toLowerCase() : absolute);
  }

  async trackFileActivity(absolute: string): Promise<void> {
    this.tracking++;
    try {
      // Queue registrations under metadata first. The workspace lock is try-only, never
      // waits on another writer, and is released before the tool starts.
      await this.owned(async () => {
        await this.guardCapture?.();
        await workspaceWrite(this.files, async () => {
          const digest = await this.activityDigest(absolute);
          // An ordinary write through an alias could touch a different, unregistered name.
          const st = await statOrAbsent(absolute);
          if (st && (!st.isFile() || st.nlink !== 1)) throw new Error("Unsafe file activity target");
          await this.assertNoForeignFileTransaction();
          await this.lease.track(this.files, this.sessionDir, digest);
        });
      });
    } finally { this.tracking--; }
  }

  async clearFileActivity(): Promise<void> {
    // Queue behind admitted registrations even if none has reached disk yet.
    if (!this.tracking && !this.lease.hasActivity) return;
    await this.owned(() => this.lease.clearActivity(this.files, this.sessionDir));
  }

  private async peerActivity(wanted?: ReadonlySet<string>): Promise<{ sessions: number; active: Set<string> }> {
    let sessions = 0;
    const active = new Set<string>();
    for await (const dir of this.foreignSessions()) {
      const lease = await inspectLease(this.files, dir);
      if (!lease) continue;
      if (lease.status === "closed") { assertIdleGuard(dir); continue; }
      sessions++;
      if (wanted?.size === 0) continue;
      for (const hash of lease.activity ?? []) if (!wanted || wanted.has(hash)) active.add(hash);
    }
    return { sessions, active };
  }

  private withActivityPaths<T>(absolutes: readonly string[], fn: (paths: Map<string, string>) => Promise<T>): Promise<T> {
    const names = new Set(absolutes);
    return this.run(async () => {
      const paths = new Map<string, string>();
      for (const name of names) paths.set(name, await this.activityDigest(name));
      return this.owned(() => fn(paths));
    });
  }

  async fileActivity(absolutes: readonly string[]): Promise<{ sessions: number; conflicts: string[] }> {
    return this.withActivityPaths(absolutes, async paths => {
      const { sessions, active } = await this.peerActivity(new Set(paths.values()));
      return { sessions, conflicts: [...paths].filter(([, hash]) => active.has(hash)).map(([name]) => name) };
    });
  }

  beginActivityWindow(): Promise<{ epoch: string; seq: number; sessions: number; active: ReadonlySet<string> }> {
    return this.owned(async () => {
      const point = await activityPoint(this.files);
      const { sessions, active } = await this.peerActivity();
      return { ...point, sessions, active };
    });
  }

  /** Committed-only queries ignore attempts, including live leases. Restore still needs assertFilesIdle. */
  peerChangesSince(
    window: { epoch: string; seq: number; active?: ReadonlySet<string> }, absolutes: readonly string[], committedOnly = false,
  ): Promise<{ conflicts: string[]; incomplete: boolean }> {
    return this.withActivityPaths(absolutes, async paths => {
      // A persisted cursor may omit the initial snapshot. Still-open leases and
      // durable completion stamps cover both sides of the transition.
      const live = committedOnly ? undefined : await this.peerActivity(new Set(paths.values()));
      const { hashes, incomplete } = await peerEvidence(this.files, this.sessionId, window, committedOnly);
      const conflicts: string[] = [];
      for (const [name, hash] of paths) {
        if (hashes.has(hash) || (live && (window.active?.has(hash) || live.active.has(hash)))) conflicts.push(name);
      }
      return { conflicts, incomplete };
    });
  }

  recordFileActivity(absolutes: readonly string[]): Promise<void> {
    return this.withActivityPaths(absolutes, paths => publishActivity(this.files, this.sessionId, [...new Set(paths.values())], "commit"));
  }

  /** Hold withWorkspaceWrite across this check and the restore to exclude new registrations. */
  async assertFilesIdle(absolutes: readonly string[], workspaceWide = false): Promise<void> {
    if (workspaceWide) {
      // A checkout can replace paths not present in the selected file snapshots.
      return this.owned(async () => {
        for await (const dir of this.foreignSessions()) {
          const lease = await inspectLease(this.files, dir);
          if (lease?.activity?.length) throw new FileActivityConflict(lease.activity.length);
        }
      });
    }
    const { conflicts } = await this.fileActivity(absolutes);
    if (conflicts.length) throw new FileActivityConflict(conflicts.length);
  }

  /** A navigation retires redo without appending a marker that would change the destination leaf. */
  async retireRedo(marker: string): Promise<void> {
    return this.owned(() => this.files.replace(path.join(this.sessionDir, "redo-retired"), sha256(marker)));
  }

  async redoRetired(marker: string): Promise<boolean> {
    return this.owned(async () => {
      const digest = await optional(() => this.files.read(path.join(this.sessionDir, "redo-retired"), 64));
      return digest !== null && (!SHA.test(digest.toString()) || digest.toString() === sha256(marker));
    });
  }

  async putBlob(data: Buffer): Promise<Ref> {
    within(data.length, STORE_LIMITS.objectFile, "single blob");
    const bytes = Buffer.from(data); // do not hash one buffer and publish a later mutation of it
    const ref = { sha256: sha256(bytes), size: bytes.length };
    return this.owned(async () => {
      await this.guardCapture?.();
      const file = this.blobPath(ref.sha256);
      await this.files.directory(path.dirname(file), true);
      const existing = await optional(() => this.files.stat(file));
      if (existing) {
        if (existing.size !== ref.size || await this.files.digest(file) !== ref.sha256) throw new Error(`Blob verification failed: ${ref.sha256}`);
      } else {
        await reserveObject(this.files, ref.size, this.limit);
        await this.files.replace(file, bytes);
      }
      return ref;
    });
  }

  getBlob(ref: Ref): Promise<Buffer> {
    return this.run(async () => {
      const file = this.blobPath(ref.sha256);
      const stat = await this.files.stat(file);
      within(stat.size, STORE_LIMITS.objectFile, "single blob read");
      if (ref.size !== undefined && stat.size !== ref.size) throw new Error(`Blob verification failed: ${ref.sha256}`);
      const data = await this.files.read(file, ref.size ?? this.limit);
      if (sha256(data) !== ref.sha256) throw new Error(`Blob verification failed: ${ref.sha256}`);
      return data;
    });
  }

  async blobExists(ref: Ref): Promise<boolean> { return (await optional(() => this.getBlob(ref))) !== null; }
  putCompressed(data: Buffer): Promise<Ref> { return this.run(async () => this.putBlob(await deflate(data))); }
  getCompressed(ref: Ref): Promise<Buffer> { return this.run(async () => inflate(await this.getBlob(ref))); }

  private async requireRefs(refs: Ref[]): Promise<void> {
    const seen = new Map<string, number>();
    for (const { sha256: sha, size } of refs) {
      if (seen.get(sha) === size) continue;
      if (seen.has(sha) || (await this.files.stat(this.blobPath(sha))).size !== size) throw new Error(`Invalid referenced blob: ${sha}`);
      seen.set(sha, size);
    }
  }

  private async turnBytes(): Promise<Buffer> { return await optional(() => this.files.read(this.turnsPath, STORE_LIMITS.turnsFile)) ?? Buffer.alloc(0); }

  /**
   * Validate the full log after reopening or a stamp change. Our own synced appends end in LF,
   * so an unchanged log can be extended without reading it again.
   */
  private async appendLog(file: string, line: string, max: number, check: (bytes: Buffer) => void): Promise<void> {
    const stamp = async () => {
      const s = await optional(() => fs.lstat(file, { bigint: true }));
      return s ? `${s.dev}:${s.ino}:${s.size}:${s.ctimeNs}:${s.mtimeNs}` : undefined;
    };
    const st = await optional(() => this.files.stat(file));
    const size = st?.size ?? 0;
    const n = Buffer.byteLength(line) + 1;
    within(size + n, max, file);
    let separator = "";
    if (st && (!this.logStamp.has(file) || this.logStamp.get(file) !== await stamp())) {
      const bytes = await this.files.read(file, max);
      check(bytes);
      if (size && bytes.at(-1) !== 10) separator = "\n";
    }
    within(size + n + separator.length, max, file);
    await reserveLog(this.files, n + separator.length);
    this.logStamp.delete(file);
    await this.files.append(file, `${separator}${line}\n`);
    this.logStamp.set(file, (await stamp())!);
  }

  /** Inspectable prefix on tail damage. Interior damage is never classified as a repairable tail. */
  readTurnHistory(): Promise<TurnHistory> {
    return this.run(async () => {
      // Inspection must not create state, a session or a lease.
      if (await optional(() => this.files.directory(this.sessionDir)) === null) return { turns: [], tail: null };
      return metadata(this.files, async () => parseTurns(await this.turnBytes(), this.turnsPath));
    });
  }

  async loadTurns(): Promise<TurnRecord[]> {
    const h = await this.readTurnHistory();
    if (h.tail) throw new Error(`${h.tail.message}; inspect readTurnHistory() before explicit repair`);
    return h.turns;
  }

  async appendTurn(input: TurnRecord): Promise<void> {
    const line = JSON.stringify(input);
    return this.owned(async () => {
      await this.guardCapture?.();
      within(Buffer.byteLength(line), STORE_LIMITS.turnRecord, "turn record");
      const turn = JSON.parse(line) as TurnRecord;
      if (turn.sessionId !== undefined && turn.sessionId !== this.sessionId) throw new Error("Wrong session in turn record");
      await this.requireRefs(turnRefs(turn));
      await this.appendLog(this.turnsPath, line, STORE_LIMITS.turnsFile, (bytes) => {
        const { tail } = parseTurns(bytes, this.turnsPath);
        if (tail) throw new Error(`${tail.message}; repair before appending`);
      });
    });
  }

  /** Save the exact damaged original first. A backup blocks GC/pruning until reviewed and moved offline. */
  recoverTurnHistoryTail(digest: string): Promise<{ backupPath: string; turns: number }> {
    return this.owned(async () => {
      const bytes = await this.turnBytes();
      const { turns, tail } = parseTurns(bytes, this.turnsPath);
      if (!tail || tail.digest !== digest) throw new Error("Turn history changed or has no damaged tail");
      const backupPath = path.join(this.sessionDir, `turns-damaged-${randomUUID()}.bak`);
      await reserveLog(this.files, bytes.length); // exact backup is also charged to the shared log pool
      await this.files.create(backupPath, bytes);
      await this.files.replace(this.turnsPath, bytes.subarray(0, tail.offset));
      return { backupPath, turns: turns.length };
    });
  }

  readJournal(): Promise<RestoreJournal | null> {
    return this.run(() => metadata(this.files, async () => {
      const bytes = await this.files.readJournalBytes(this.journalPath);
      if (!bytes) return null;
      const j = parseJournal(bytes, this.journalPath);
      writeContext(this.files)?.legacy.set(this.journalPath, sha256(bytes));
      return j;
    }));
  }

  private journalChange<T>(fn: () => Promise<T>): Promise<T> {
    return this.run(() => workspaceWrite(this.files, () => this.owned(async () => {
      await this.assertNoForeignFileTransaction();
      return fn();
    })));
  }

  private async saveJournal(input: RestoreJournal, exclusive: boolean): Promise<void> {
    const line = JSON.stringify(input);
    return this.journalChange(async () => {
      const length = Buffer.byteLength(line);
      within(length, STORE_LIMITS.journalFile, "restore journal");
      const j = parseJournal(Buffer.from(line), this.journalPath);
      const prev = await this.files.readJournalBytes(this.journalPath);
      const legacy = writeContext(this.files)!.legacy;
      if (prev) {
        if (exclusive) throw new Error(`Unfinished restore journal already exists: ${this.journalPath}`);
        const old = parseJournal(prev, this.journalPath);
        const same = old.txId !== undefined ? old.txId === j.txId : old.version === 2 && legacy.get(this.journalPath) === sha256(prev);
        const ops = (record: RestoreJournal) => record.ops.map(({ abs: _ignored, ...op }) => op);
        const progress = old.version === 3
          ? ((old.phase ?? "apply") === "apply" && (j.phase ?? "apply") === "apply" && j.done >= old.done) ||
            ((old.phase ?? "apply") === "apply" && j.phase === "compensating" && j.done === old.done) ||
            (old.phase === "compensating" && j.phase === "compensating" && j.done <= old.done)
          : j.done >= old.done;
        const phase = j.phase ?? "apply";
        const samePhase = (old.phase ?? "apply") === phase;
        // Arm at the current cursor, retain the same proof across a rollback decision,
        // and retire it only with progress for that exact operation.
        const linkProgress = old.pendingLink
          ? j.pendingLink
            ? j.done === old.done && isDeepStrictEqual(j.pendingLink, old.pendingLink)
            : samePhase && j.done === old.pendingLink.index + (phase === "apply" ? 1 : 0)
          : !j.pendingLink || (samePhase && j.done === old.done && j.pendingLink.phase === phase);
        if (!same || old.version !== j.version || !progress || !linkProgress || !isDeepStrictEqual(j.fileTurn, old.fileTurn) || !isDeepStrictEqual(ops(j), ops(old))) throw new Error("Restore journal transaction mismatch");
        await reserveSpace(this.stateDir, length, 0); // progress may use reserved space
        await this.files.replaceManagement(this.journalPath, line);
      } else {
        if (legacy.has(this.journalPath)) throw new Error("Missing previously observed restore journal");
        if (exclusive && j.done !== 0) throw new Error("Cannot start a partially completed restore journal");
        if (j.pendingLink) throw new Error("Cannot start a restore journal with a pending link");
        const creates = j.ops.filter((op, i) => i >= j.done && op.expected === null && op.write).length;
        const reversals = j.version === 3 ? j.ops.filter((op) => op.write === null && op.rescue).length : 0;
        // Fixed proof fields (including two decimal uint64s), plus the escaped transaction id.
        // Leave room for assigning an id to a legacy v2 journal and for the longer rollback phase.
        const proof = creates + reversals ? 512 + Buffer.byteLength(JSON.stringify(j.txId ?? "")) : 0;
        const largest = length + String(j.ops.length).length - String(j.done).length + proof + (j.version === 3 ? 16 : 0);
        within(largest, STORE_LIMITS.journalFile, "restore journal progress headroom");
        // Each create requires a pre-link write in addition to normal progress, in either direction.
        const writes = 1 + j.ops.length - j.done + creates + (j.version === 3 ? 1 + j.ops.length + reversals : 0);
        within(largest * writes, STORE_LIMITS.journalProgressIO, "restore journal progress I/O");
        await this.requireRefs(journalRefs(j));
        await reserveSpace(this.stateDir, 2 * largest, 0); // admission leaves room for an atomic progress replacement
        await this.files.publishJournal(this.journalPath, line);
      }
      legacy.set(this.journalPath, sha256(line));
    });
  }

  beginJournal(j: RestoreJournal): Promise<void> { return this.saveJournal(j, true); }
  writeJournal(j: RestoreJournal): Promise<void> { return this.saveJournal(j, false); }

  clearJournal(txId?: string): Promise<void> {
    return this.journalChange(async () => {
      const bytes = await this.files.readJournalBytes(this.journalPath);
      if (!bytes) { if (txId !== undefined) throw new Error("Missing restore journal"); return; }
      const j = parseJournal(bytes, this.journalPath);
      const legacy = writeContext(this.files)!.legacy;
      if (j.txId !== txId || (txId === undefined && (j.version !== 2 || legacy.get(this.journalPath) !== sha256(bytes)))) {
        throw new Error("Restore journal transaction mismatch");
      }
      try { await this.files.unlink(this.journalPath); }
      catch (error) {
        // Rethrow if the journal remains. Otherwise unlink succeeded; retry the directory sync.
        if (await optional(() => this.files.stat(this.journalPath))) throw error;
        await this.files.syncDir(path.dirname(this.journalPath));
      }
      legacy.delete(this.journalPath);
    });
  }

  appendAction(record: GitActionResult & { project: string; at: string }): Promise<void> {
    return this.owned(async () => {
      const line = JSON.stringify(record);
      within(Buffer.byteLength(line), STORE_LIMITS.actionRecord, "Git action record");
      await this.appendLog(this.actionsPath, line, STORE_LIMITS.actionsFile, (bytes) => {
        for (const l of decode(bytes).split("\n")) if (l.trim()) JSON.parse(l);
      });
    });
  }

  makeRescueDir(): Promise<string> {
    return this.owned(async () => {
      const root = path.join(this.sessionDir, "rescue");
      await this.files.directory(root, true);
      const dir = path.join(root, `${nowIso().replace(/[:.]/g, "-")}-${randomUUID()}`);
      await fs.mkdir(dir, { mode: 0o700 });
      await this.files.syncDir(root);
      return dir;
    });
  }

  cleanupOldSessions(retain: number): Promise<string[]> {
    return this.run(() => workspaceWrite(this.files, () => this.owned(() => prune(this.files, this.sessionId, retain))));
  }

  tryCleanupOldSessions(retain: number): Promise<boolean> {
    return this.run(() => workspaceWrite(this.files, async () => {
      await this.owned(() => prune(this.files, this.sessionId, retain));
      return true;
    }, () => false));
  }

  private maintenance<T>(fn: () => Promise<T>): Promise<T> {
    return this.run(async () => {
      await this.files.directory(this.stateDir, true);
      return workspaceWrite(this.files, () => metadata(this.files, fn));
    });
  }

  /** Offline maintenance: construct Store, do NOT call init/openSession. Refuses active,
   * crashed or unmanaged sessions and corrupt/unreviewed roots; bytes = object bytes freed. */
  collectGarbage(): Promise<{ removed: number; bytes: number }> {
    return this.maintenance(async () => { await this.base(); return garbage(this.files); });
  }
  /** Explicitly abandon a crashed session's in-memory refs; never steals a live kernel lease. */
  recoverSessionLease(): Promise<void> { return this.run(() => metadata(this.files, () => recoverLease(this.files, this.sessionDir))); }
  /** Finish a detached prune, or cancel its intent without deleting a still-attached session. */
  resumeCleanup(): Promise<void> { return this.maintenance(() => resumePrune(this.files)); }
}
