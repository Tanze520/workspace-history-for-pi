import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Store, STORE_LIMITS } from "../src/store.ts";
import type { FileChange, ProjectTurn, Ref, RestoreJournal, TurnRecord } from "../src/types.ts";

async function sandbox(t: TestContext, limit?: number) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wsfp-store-"));
  const state = path.join(root, "state");
  const stores: Store[] = [];
  const make = (id = "s") => {
    const s = new Store(state, id, { workspaceRoot: root, maxStoreBytes: limit });
    stores.push(s); return s;
  };
  t.after(async () => { try { await Promise.all(stores.map(s => s.close())); } finally { await fs.rm(root, { recursive: true, force: true }); } });
  const store = make();
  await store.init();
  return { root, state, make, store };
}
const turn = (id: string, projects: ProjectTurn[] = []): TurnRecord => ({ id, seq: 1, sessionId: "s", prompt: "x", userEntryId: "u", beforeLeafId: "b", finalLeafId: "f", startedAt: "", settledAt: "", projects });
const op = (write: Ref | null) => ({ project: ".", path: "f", abs: "", type: "file" as const, write, expected: null });
const journal = (write: Ref | null = null, txId?: string): RestoreJournal => ({ version: 2, txId, done: 0, ops: [op(write)] });
const action = { project: ".", at: new Date().toISOString(), kind: "checkout", status: "refused", message: "no" } as const;

function project(before: Ref, after: Ref, index: Ref, protectedRef: Ref): ProjectTurn {
  const f: FileChange = { path: "f", before, after, beforeSource: "snapshot", beforeType: "file", afterType: "file", binary: false };
  const head = { ref: "HEAD", sha: null };
  return { project: ".", headBefore: head, headAfter: head, headMoved: false, commitsCreated: 0, commitsPushed: false, mergesInRange: 0,
    stagingChanged: true, indexBefore: index, indexBeforeFp: "", indexAfterFp: "", inProgressAfter: [], stashChanged: false,
    d0Paths: [], preTurnDirtyFiles: [{ ...f, before: protectedRef, after: null }], files: [f], unavailablePaths: [] };
}

test("complete unterminated last record survives; damaged tail requires digest-bound backed-up repair", async (t) => {
  const { store, make } = await sandbox(t);
  await fs.writeFile(store.turnsPath, JSON.stringify(turn("α")));
  await store.appendTurn(turn("β"));
  const good = await fs.readFile(store.turnsPath);
  const bad = Buffer.concat([good, Buffer.from([0x7b, 0xff])]);
  await fs.writeFile(store.turnsPath, bad);
  const inspected = await store.readTurnHistory();
  assert.deepEqual(inspected.turns.map(x => x.id), ["α", "β"]);
  assert.equal(inspected.tail?.line, 3); assert.equal(inspected.tail.offset, good.length);
  await assert.rejects(store.loadTurns(), /Invalid turn history/);
  await assert.rejects(store.appendTurn(turn("new")), /repair before appending/);
  await assert.rejects(store.recoverTurnHistoryTail("wrong"), /changed/);
  assert.deepEqual(await fs.readFile(store.turnsPath), bad);
  const { backupPath, turns } = await store.recoverTurnHistoryTail(inspected.tail.digest);
  assert.equal(turns, 2); assert.deepEqual(await fs.readFile(backupPath), bad);
  assert.deepEqual(await fs.readFile(store.turnsPath), good);
  await store.appendTurn(turn("new")); await store.close();
  await assert.rejects(make("offline").collectGarbage(), /Unreviewed/);
  await fs.unlink(backupPath);
  assert.deepEqual(await make("offline").collectGarbage(), { removed: 0, bytes: 0 });
});

test("faults replacing or unlinking a journal propagate and preserve the unfinished transaction", async (t) => {
  const { store } = await sandbox(t);
  const j = journal(null, "fault"); await store.beginJournal(j);
  const rename = fs.rename;
  const failRename = t.mock.method(fs, "rename", async (...args: Parameters<typeof fs.rename>) => {
    if (args[1] === store.journalPath) throw new Error("injected rename failure");
    return rename(...args);
  });
  await assert.rejects(store.writeJournal({ ...j, done: 1 }), /injected rename failure/);
  assert.equal((await store.readJournal())!.done, 0);
  failRename.mock.restore(); await store.writeJournal({ ...j, done: 1 });
  const unlink = fs.unlink;
  const failUnlink = t.mock.method(fs, "unlink", async (...args: Parameters<typeof fs.unlink>) => {
    if (args[0] === store.journalPath) throw new Error("injected unlink failure");
    return unlink(...args);
  });
  await assert.rejects(store.clearJournal("fault"), /injected unlink failure/);
  assert.equal((await store.readJournal())!.txId, "fault");
  failUnlink.mock.restore(); await store.clearJournal("fault");
});

test("another session's unfinished file transaction blocks new workspace mutations even after the owner exits", async (t) => {
  const {store, make}=await sandbox(t);
  await store.beginJournal(journal(null,"owner")); await store.close();
  const peer=make("peer"); await peer.openSession(); let ran=false;
  await assert.rejects(peer.withWorkspaceWrite(async()=>{ran=true;}), /Another session has a pending restore/);
  await assert.rejects(peer.beginJournal(journal(null,"later")), /Another session has a pending restore/);
  assert.equal(ran,false); assert.equal(await peer.readJournal(),null);
  const reopened=make(); await reopened.openSession(); await reopened.clearJournal("owner");
  await peer.withWorkspaceWrite(async()=>{ran=true;});assert.equal(ran,true);
});

test("accounted puts do not rescan the object pool, including in a new Store instance", async (t) => {
  const { store, make } = await sandbox(t, 5);
  await store.putBlob(Buffer.from("ab"));
  const peer = make("peer"); await peer.init();
  const readdir = fs.readdir;
  t.mock.method(fs, "readdir", (...args: Parameters<typeof fs.readdir>) => {
    if (args[0] === store.objectsDir) throw new Error("unexpected object inventory");
    return readdir(...args);
  });
  await peer.putBlob(Buffer.from("xyz"));
  await assert.rejects(store.putBlob(Buffer.from("z")), /quota exceeded/);
});

test("interior corruption with later valid history is never truncated as a tail", async (t) => {
  const { store } = await sandbox(t);
  const original = `${JSON.stringify(turn("a"))}\nnull\n${JSON.stringify(turn("b"))}\n`;
  await fs.writeFile(store.turnsPath, original);
  await assert.rejects(store.readTurnHistory(), /Invalid turn history.*:2/);
  await assert.rejects(store.recoverTurnHistoryTail("anything"), /Invalid turn history/);
  assert.equal(await fs.readFile(store.turnsPath, "utf8"), original);
});

test("exclusive journal, ownership/immutable ops, legacy CAS within the same workspace lock only", async (t) => {
  const { store } = await sandbox(t);
  const a = journal(null, "a");
  await store.beginJournal(a);
  await assert.rejects(store.beginJournal(a), /already exists/);
  await assert.rejects(store.writeJournal({ ...a, txId: "b" }), /transaction mismatch/);
  await assert.rejects(store.writeJournal({ ...a, ops: [ { ...op(null), path: "changed" } ] }), /transaction mismatch/);
  await assert.rejects(store.clearJournal(), /transaction mismatch/);
  await assert.rejects(store.clearJournal("b"), /transaction mismatch/);
  assert.equal((await store.readJournal())!.txId, "a");
  await store.writeJournal({ ...a, done: 1 });
  await assert.rejects(store.writeJournal(a), /transaction mismatch/);
  await store.clearJournal("a");
  await store.writeJournal(journal()); // compatibility seed, without id
  const observed = (await store.readJournal())!;
  await assert.rejects(store.writeJournal({ ...observed, done: 1 }), /transaction mismatch/);
  await store.withWorkspaceWrite(async () => {
    const old = (await store.readJournal())!;
    await store.withWorkspaceWrite(async () => store.writeJournal({ ...old, done: 1 }));
    await store.clearJournal();
  });
  assert.equal(await store.readJournal(), null);
});

test("GC marks all sessions' before/after, pre-turn dirty, index and incomplete journal refs; all-or-nothing preflight", async (t) => {
  const { store, make } = await sandbox(t);
  const [before, after, index, dirty, jr, orphan] = await Promise.all(["old", "new", "compressed", "dirty", "transaction", "orphan"].map(s => store.putBlob(Buffer.from(s))));
  await store.appendTurn(turn("t", [project(before, after, index, dirty)]));
  const other = make("second"); await other.openSession(); await other.beginJournal(journal(jr, "open"));
  const offline = make("admin");
  await assert.rejects(offline.collectGarbage(), /refusing GC/);
  await Promise.all([store.close(), other.close()]);
  await fs.appendFile(store.turnsPath, "{broken");
  await assert.rejects(offline.collectGarbage(), /Invalid turn history/);
  assert.ok(await store.blobExists(orphan));
  await fs.writeFile(store.turnsPath, JSON.stringify(turn("t", [project(before, after, index, dirty)])) + "\n");
  const original = await fs.readFile(other.journalPath);
  await fs.writeFile(other.journalPath, JSON.stringify({ version: 2, ops: [{}], done: 0 }));
  await assert.rejects(offline.collectGarbage(), /Invalid restore journal/);
  assert.ok(await store.blobExists(orphan));
  await fs.writeFile(other.journalPath, original);
  const bad = { ...turn("bad"), prompt: null };
  await fs.appendFile(store.turnsPath, JSON.stringify(bad) + "\n");
  await assert.rejects(offline.collectGarbage(), /damaged turn metadata/);
  assert.ok(await store.blobExists(orphan));
  await fs.writeFile(store.turnsPath, JSON.stringify(turn("t", [project(before, after, index, dirty)])) + "\n");
  assert.deepEqual(await offline.collectGarbage(), { removed: 1, bytes: orphan.size });
  assert.equal(await store.blobExists(orphan), false);
  for (const r of [before, after, index, dirty, jr]) assert.ok(await store.blobExists(r));
  await assert.rejects(fs.stat(offline.sessionDir), { code: "ENOENT" }); // no implicit session on offline GC
});

test("offline tail inspection never creates a session; workspace Git intent pins all sessions and blobs", async (t) => {
  const { store, state, make } = await sandbox(t);
  const offline = make("inspect-only"); assert.deepEqual(await offline.readTurnHistory(), { turns: [], tail: null });
  await assert.rejects(fs.lstat(offline.sessionDir), { code: "ENOENT" });
  const closed = make("closed"); await closed.init(); const ref = await closed.putBlob(Buffer.from("pinned")); await closed.close();
  const intent = path.join(state, "git-intent.json"); await fs.writeFile(intent, "{broken");
  await assert.rejects(store.cleanupOldSessions(1), /Git intent/); await fs.stat(closed.sessionDir);
  await assert.rejects(offline.resumeCleanup(), /Git intent/); await store.close();
  await assert.rejects(offline.collectGarbage(), /Git intent/);
  assert.ok(await closed.blobExists(ref));
  await fs.unlink(intent);
  assert.deepEqual(await offline.collectGarbage(), { removed: 1, bytes: ref.size });
});

test("bounded file/record/log-pool admission; oversized history refuses before reading; separate journal budget", async (t) => {
  const { store, make } = await sandbox(t, 0);
  await assert.rejects(store.putBlob(Buffer.from("1")), /quota/);
  await assert.rejects(store.appendTurn({ ...turn("oversize"), prompt: "x".repeat(STORE_LIMITS.turnRecord) }), /turn record/);
  await assert.rejects(store.appendAction({ ...action, message: "x".repeat(STORE_LIMITS.actionRecord) }), /Git action record/);
  await fs.writeFile(store.turnsPath, ""); await fs.truncate(store.turnsPath, STORE_LIMITS.turnsFile + 1);
  await assert.rejects(store.readTurnHistory(), /size limit/);
  await assert.rejects(store.appendTurn(turn("full")), /size limit/);
  await fs.truncate(store.turnsPath, 0);
  await fs.writeFile(store.actionsPath, ""); await fs.truncate(store.actionsPath, STORE_LIMITS.actionsFile + 1);
  await assert.rejects(store.appendAction(action), /size limit/);
  await fs.truncate(store.actionsPath, 0);
  const full = make("full"); await full.openSession();
  // Sparse files only; simulate a pre-migration log pool already at its aggregate ceiling.
  await fs.writeFile(full.turnsPath, ""); await fs.truncate(full.turnsPath, STORE_LIMITS.logPool); await full.close();
  await assert.rejects(store.appendTurn(turn("over-global-limit")), /shared history\/action log pool/);
  const many = journal(null, "too-amplified");
  many.ops = Array.from({ length: 4096 }, () => op(null));
  await assert.rejects(store.beginJournal(many), /progress I\/O/);
  assert.equal(await store.readJournal(), null);
  await store.beginJournal(journal(null, "headroom")); await store.writeJournal({ ...journal(null, "headroom"), done: 1 });
  await store.clearJournal("headroom");
  await fs.writeFile(store.journalPath, ""); await fs.truncate(store.journalPath, STORE_LIMITS.journalFile + 1);
  await assert.rejects(store.readJournal(), /size limit/);
});

test("low disk headroom refuses ordinary publishing but lets a small journal finish", async (t) => {
  const { store } = await sandbox(t);
  t.mock.method(fs, "statfs", async () => ({ bsize: 4096n, bavail: 256n }));
  await assert.rejects(store.putBlob(Buffer.from("data")), /journal headroom/);
  await assert.rejects(store.appendTurn(turn("x")), /journal headroom/);
  await store.beginJournal(journal(null, "small")); await store.writeJournal({ ...journal(null, "small"), done: 1 });
  await store.clearJournal("small");
});

test("private state, no symlink/path/hardlink escape including dangling lease and failed writes", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX modes and symlinks");
  const { root, state, store, make } = await sandbox(t);
  const outside = path.join(root, "outside"); await fs.mkdir(outside); const victim = path.join(outside, "v"); await fs.writeFile(victim, "victim", { mode: 0o644 });
  for (const id of ["..", "a/b", "a\\b", "CON", "s.", "s:alt"]) assert.throws(() => make(id), /Invalid session id/);
  assert.throws(() => new Store(outside, "s", { workspaceRoot: state }), /inside workspace/);
  await fs.symlink(outside, path.join(root, "link"));
  await assert.rejects(new Store(path.join(root, "link", "deep", "state"), "s", { workspaceRoot: root }).init(), /Unsafe/);
  assert.deepEqual(await fs.readdir(outside), ["v"]);
  const ref = await store.putBlob(Buffer.from("test")); await store.appendTurn(turn("t")); await store.beginJournal(journal(ref, "x"));
  const obj = path.join(store.objectsDir, ref.sha256.slice(0, 2), ref.sha256);
  for (const d of [state, store.sessionDir, path.dirname(obj), await store.makeRescueDir()]) assert.equal((await fs.stat(d)).mode & 0o777, 0o700);
  for (const f of [obj, store.turnsPath, store.journalPath, path.join(store.sessionDir, "lease.json")]) assert.equal((await fs.stat(f)).mode & 0o777, 0o600);
  await fs.unlink(obj); await fs.link(victim, obj);
  await assert.rejects(store.putBlob(Buffer.from("test")), /Unsafe state file/);
  await assert.rejects(store.getBlob(ref), /Unsafe state file/);
  await fs.unlink(store.turnsPath); await fs.symlink(victim, store.turnsPath);
  await assert.rejects(store.appendTurn(turn("no")), /Unsafe state file/);
  assert.equal(await fs.readFile(victim, "utf8"), "victim"); assert.equal((await fs.stat(victim)).mode & 0o777, 0o644);
  const loose = path.join(root, "group-writable"); await fs.mkdir(loose); await fs.chmod(loose, 0o777);
  const relaxed = new Store(path.join(loose, "state"), "s", { workspaceRoot: root }); await relaxed.init();
  assert.equal((await fs.stat(path.join(loose, "state"))).mode & 0o777, 0o700);
  assert.equal((await fs.stat(loose)).mode & 0o777, 0o777, "ancestors are never chmod-ed");
  await relaxed.close();
  // Owner and permission bits are never a reason to refuse: a state tree that already exists with loose modes is
  // used as-is and tightened where we own it; only links and non-regular files still fail.
  const shared = path.join(root, "shared", "state"); await fs.mkdir(path.join(shared, "sessions"), { recursive: true });
  await fs.chmod(shared, 0o777); await fs.writeFile(path.join(shared, "metadata.lock"), "", { mode: 0o666 });
  const lockMode = (await fs.stat(path.join(shared, "metadata.lock"))).mode & 0o777; // 0666 & ~umask
  const inherited = new Store(shared, "s", { workspaceRoot: root }); await inherited.init();
  assert.equal((await fs.stat(shared)).mode & 0o777, 0o700, "a directory we own is tightened");
  assert.equal((await fs.stat(path.join(shared, "metadata.lock"))).mode & 0o777, lockMode, "lock files are never re-chmod-ed");
  await inherited.putBlob(Buffer.from("shared")); await inherited.close();
  const other = make("closed"); await other.init(); await other.close();
  const lease = path.join(other.sessionDir, "lease.json"); await fs.unlink(lease); await fs.symlink(path.join(outside, "missing"), lease);
  await assert.rejects(other.openSession(), /Unsafe state file/);
  await assert.rejects(other.recoverSessionLease(), /Unsafe state file/);
  await assert.rejects(store.cleanupOldSessions(1), /Unsafe state file/);
  assert.equal((await fs.lstat(lease)).isSymbolicLink(), true);
});

test("an async chain can re-enter the workspace lock, overlapping sibling branches cannot", async (t) => {
  const { store } = await sandbox(t);
  await store.withWorkspaceWrite(async () => {
    let enter!: () => void, done!: () => void;
    const entered = new Promise<void>(r => { enter = r; });
    const gate = new Promise<void>(r => { done = r; });
    const child = store.withWorkspaceWrite(async () => { enter(); await gate; return store.withWorkspaceWrite(async () => 42); });
    await entered;
    try { await assert.rejects(store.withWorkspaceWrite(async () => 0), /another async branch/); }
    finally { done(); }
    assert.equal(await child, 42);
  });
});

test("close drains nested old I/O, rejects new admission, and late detached context cannot reuse a released lock", async (t) => {
  const { store, make } = await sandbox(t);
  const peer = make("peer"); await peer.openSession();
  let enter!: () => void, resume!: () => void, detached!: () => void;
  const entered = new Promise<void>(r => { enter = r; });
  const gate = new Promise<void>(r => { resume = r; });
  const late = new Promise<void>(r => { detached = r; });
  let background!: Promise<unknown>;
  const writing = store.withWorkspaceWrite(async () => {
    background = late.then(() => peer.withWorkspaceWrite(async () => {}));
    enter(); await gate;
    await store.appendTurn(turn("finished"));
  });
  await entered; const closing = store.close();
  await assert.rejects(store.putBlob(Buffer.from("late")), /closing/);
  await assert.rejects(make().openSession(), /lease active/);
  resume(); await Promise.all([writing, closing]);
  assert.equal((await store.loadTurns())[0].id, "finished");
  await peer.withWorkspaceWrite(async () => { detached(); await assert.rejects(background, /lock busy/); });
  await make().openSession();
});
