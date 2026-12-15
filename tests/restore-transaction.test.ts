import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { appliedTurns, applyPreTurnDirtySteps, applySteps, projectByRel, recoverJournal, stepsForTurn } from "../src/restore.ts";
import { Store } from "../src/store.ts";
import { ROOT_FILES_REL, type FileChange, type FileOp, type PlanStep, type RestoreJournal, type Scope, type TurnRecord } from "../src/types.ts";
import { sha256 } from "../src/util.ts";
import { git } from "./helpers/fixture.ts";

const bytes = (s: string) => ({ sha256: sha256(s), size: Buffer.byteLength(s) });
const state = (s: string) => ({ sha256: sha256(s), type: "file" as const, mode: 0o644 });
const change = (p: string, a: string, b: string): FileChange => ({ path: p, before: bytes(a), after: bytes(b),
  beforeSource: "snapshot", beforeType: "file", afterType: "file", modeBefore: 0o644, modeAfter: 0o644, binary: false });
const op = (p: string, a: string, b: string): FileOp => ({ project: ".", path: p, abs: "", expected: state(a), write: bytes(b), type: "file", mode: 0o644 });

/** Crash injection at the Store boundary; all workspace reads, staging and replacements are real. */
async function fixture(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wsfp-restore-tx-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await git(dir, "init", "-q");
  const project = { root: dir, rel: ".", key: "local" };
  const scope: Scope = { kind: "git", workspaceRoot: dir, projects: [project], skipped: [] };
  let journal: RestoreJournal | null = null;
  const progress: number[] = [];
  const blobs = new Map(["A", "B", "C", "D", "link", "other"].map((b) => [sha256(b), Buffer.from(b)]));
  const store = {
    async withWorkspaceWrite<T>(fn: () => Promise<T>) { return fn(); },
    async readJournal() { return structuredClone(journal); },
    async beginJournal(j: RestoreJournal) { assert.equal(journal, null); journal = structuredClone(j); },
    async writeJournal(j: RestoreJournal) { assert.equal(j.txId, journal?.txId); journal = structuredClone(j); progress.push(j.done); },
    async clearJournal(id?: string) { assert.equal(id, journal?.txId); journal = null; },
    async getBlob(ref: ReturnType<typeof bytes>) { const b = blobs.get(ref.sha256); if (!b) throw new Error("missing fixture blob"); return b; },
  } as unknown as Store;
  const steps = (...files: FileChange[]): PlanStep[] => files.map((f, i) => ({ turnId: String(i), seq: i, kind: "redo", project, files: [f] }));
  return { dir, scope, store, progress, blobs, steps, read: (p: string) => fs.readFile(path.join(dir, p), "utf8"),
    write: (p: string, s: string) => fs.writeFile(path.join(dir, p), s, { mode: 0o644 }) };
}

test("all blobs AND the per-path chain are checked before the journal or any workspace write", async (t) => {
  const f = await fixture(t);
  await f.write("first", "A"); await f.write("last", "B");
  const s = f.steps(change("first", "A", "B"), change("last", "B", "C"));
  f.blobs.set(sha256("C"), Buffer.from("D"));
  await assert.rejects(applySteps(s, f.scope, f.store), /blob/);
  assert.equal(await f.read("first"), "A"); assert.equal(await f.store.readJournal(), null);
  // Even an exact already-written match may not erase a broken later link.
  await f.write("first", "B");
  await assert.rejects(applySteps(f.steps(change("first", "A", "B"), change("first", "D", "C")), f.scope, f.store, { allowAlreadyWritten: true }), /链式|chain/i);
  // Pinning a checkout match must not hide corruption of the original source blob.
  f.blobs.set(sha256("A"), Buffer.from("D"));
  await assert.rejects(applySteps(f.steps(change("first", "A", "B")), f.scope, f.store, { allowAlreadyWritten: true }), /blob/);
  assert.equal(await f.store.readJournal(), null);
});

test("recovery simulates repeated/interleaved paths, recording i+1 for both landed and executed operations", async (t) => {
  const f = await fixture(t);
  await f.write("one", "B"); await f.write("two", "D");
  await f.store.beginJournal({ version: 2, txId: "recovery", done: 0, ops: [op("one", "A", "B"), op("two", "D", "A"), op("one", "B", "C")] });
  // Recovery authorization is for exactly the current step, not any convenient future target.
  await f.write("two", "A");
  await assert.rejects(recoverJournal(f.store, f.scope));
  assert.deepEqual(f.progress, []);
  await f.write("two", "D"); await f.write("one", "C");
  await assert.rejects(recoverJournal(f.store, f.scope));
  await f.write("one", "B");
  const r = await recoverJournal(f.store, f.scope);
  assert.deepEqual(f.progress, [1, 2, 3]); assert.equal(r?.restored, 2);
  assert.equal(await f.read("one"), "C"); assert.equal(await f.read("two"), "A");
});

test("injected ENOSPC after real file rename: durable journal survives reopening and refuses a later external edit", async (t) => {
  const f = await fixture(t), dir = path.join(f.dir, '.private-state');
  const store = new Store(dir,'enospc',{workspaceRoot:f.dir}); await store.openSession();
  try {
    for (const s of ['A','B','C']) await store.putBlob(Buffer.from(s));
    await f.write('one','A');await f.write('two','A');
    t.mock.method(store,'writeJournal',async () => { throw Object.assign(new Error('injected disk full'), {code:'ENOSPC'}); });
    await assert.rejects(applySteps(f.steps(change('one','A','B'),change('two','A','C')),f.scope,store), {code:'ENOSPC'});
    assert.equal(await f.read('one'),'B');assert.equal(await f.read('two'),'A');assert.equal((await store.readJournal())?.done,0);
  } finally {await store.close();}
  const reopened = new Store(dir,'enospc',{workspaceRoot:f.dir});await reopened.openSession();
  try {
    await f.write('two','external');await assert.rejects(recoverJournal(reopened,f.scope));
    assert.equal(await f.read('two'),'external'); assert.equal((await reopened.readJournal())?.done,0);
    await f.write('two','A');await recoverJournal(reopened,f.scope);
    assert.equal(await f.read('one'),'B');assert.equal(await f.read('two'),'C');assert.equal(await reopened.readJournal(),null);
  } finally {await reopened.close();}
});

test("a failed clear is not success; the completed prefix is rechecked and new writes cannot replace the journal", async (t) => {
  const f = await fixture(t); await f.write("one", "A");
  const clear = f.store.clearJournal.bind(f.store);
  f.store.clearJournal = async () => {}; // even a silent storage failure is not success
  await assert.rejects(applySteps(f.steps(change("one", "A", "B")), f.scope, f.store));
  const pending = await f.store.readJournal(); assert.equal(pending?.done, 1); assert.ok(pending?.txId);
  await assert.rejects(applySteps([], f.scope, f.store));
  assert.deepEqual(await f.store.readJournal(), pending);
  f.store.clearJournal = clear; await f.write("one", "D");
  await assert.rejects(recoverJournal(f.store, f.scope));
  assert.deepEqual(await f.store.readJournal(), pending);
  await f.write("one", "B"); await recoverJournal(f.store, f.scope); assert.equal(await f.store.readJournal(), null);
});

test("a truncated journal and missing expected precondition never authorize a replacement plan", async (t) => {
  const f = await fixture(t); await f.write("one", "A");
  const { expected: _, ...invalid } = op("one", "A", "B");
  await f.store.beginJournal({ version: 2, done: 0, ops: [invalid] });
  await assert.rejects(recoverJournal(f.store, f.scope));
  await assert.rejects(applySteps(f.steps(change("one", "A", "B")), f.scope, f.store));
  f.store.readJournal = async () => { throw new Error("Invalid restore journal"); };
  await assert.rejects(applySteps([], f.scope, f.store), /Invalid restore journal/);
  assert.equal(await f.read("one"), "A"); assert.deepEqual(f.progress, []);
});

test("an edit during the per-op blob read survives; failure staging a symlink never removes the existing file", async (t) => {
  const f = await fixture(t); await f.write("one", "A");
  const load = f.store.getBlob.bind(f.store); let reads = 0;
  f.store.getBlob = async (ref) => { if (++reads === 2) await f.write("one", "D"); return load(ref); };
  await assert.rejects(applySteps(f.steps(change("one", "A", "B")), f.scope, f.store));
  assert.equal(await f.read("one"), "D"); assert.equal((await f.store.readJournal())?.done, 0);
  await f.write("one", "A"); await recoverJournal(f.store, f.scope);
  t.mock.method(fs, "symlink", async () => { throw new Error("staging failed"); });
  await assert.rejects(applySteps(f.steps({ ...change("one", "B", "link"), afterType: "symlink" }), f.scope, f.store), /staging failed/);
  assert.equal(await f.read("one"), "B"); assert.equal((await f.store.readJournal())?.done, 0);
});

test("file↔symlink replacement leaves the old leaf in place until rename, without writing through links", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlinks");
  const f = await fixture(t); await f.write("one", "A"); await f.write("link", "D");
  const original = fs.rename.bind(fs); const types: string[] = [];
  t.mock.method(fs, "rename", async (...args: Parameters<typeof original>) => {
    if (args[1] === path.join(f.dir, "one")) types.push((await fs.lstat(args[1])).isSymbolicLink() ? "symlink" : "file");
    return original(...args);
  });
  const fileToLink = { ...change("one", "A", "link"), afterType: "symlink" as const };
  await applySteps(f.steps(fileToLink), f.scope, f.store);
  assert.equal(await fs.readlink(path.join(f.dir, "one")), "link");
  await applySteps(f.steps({ ...change("one", "link", "B"), beforeType: "symlink" }), f.scope, f.store);
  assert.deepEqual(types, ["file", "symlink"]); assert.equal(await f.read("one"), "B"); assert.equal(await f.read("link"), "D");
});

test("checkout matches survive a crash before their turn without skipping later writes to the same path", async (t) => {
  const f = await fixture(t);
  await f.write("first", "A"); await f.write("landed", "B");
  const steps = f.steps(change("first", "A", "C"),
    { ...change("landed", "link", "B"), beforeType: "symlink", modeBefore: 0o777 }, change("landed", "B", "D"));
  t.mock.method(f.store, "writeJournal", async () => { throw new Error("interrupted"); }, { times: 1 });
  await assert.rejects(applySteps(steps, f.scope, f.store, { allowAlreadyWritten: true }), /interrupted/);
  assert.equal((await f.store.readJournal())?.done, 0);
  const result = await recoverJournal(f.store, f.scope);
  assert.equal(result?.restored, 1);
  assert.deepEqual(f.progress, [1, 2, 3]);
  assert.equal(await f.read("first"), "C"); assert.equal(await f.read("landed"), "D");
  assert.equal(await f.store.readJournal(), null);
});

test("compensation reverses file writes but preserves the exact post-checkout state", async (t) => {
  const f = await fixture(t);
  await f.write("landed", "B"); await f.write("pending", "C");
  const persist = f.store.writeJournal.bind(f.store), failure = new Error("interrupted");
  f.store.writeJournal = async (j) => {
    if (j.phase === "apply" && j.done === 2) throw failure;
    await persist(j);
  };
  const steps = f.steps(change("landed", "A", "B"), change("pending", "C", "D"));
  await assert.rejects(applySteps(steps, f.scope, f.store, { allowAlreadyWritten: true, compensateOnFailure: true }), { cause: failure });
  assert.equal(await f.read("landed"), "B"); assert.equal(await f.read("pending"), "C");
  assert.equal(await f.store.readJournal(), null);
});

test("checkout skips match type AND mode; protected-file replay rejects an unconfirmed third state", async (t) => {
  const f = await fixture(t); await f.write("one", "B");
  await assert.rejects(applySteps(f.steps(change("one", "A", "B")), f.scope, f.store), { name: "RestoreConflictError" });
  if (process.platform !== "win32") {
    await fs.chmod(path.join(f.dir, "one"), 0o755);
    await assert.rejects(applySteps(f.steps(change("one", "A", "B")), f.scope, f.store, { allowAlreadyWritten: true }));
    await fs.chmod(path.join(f.dir, "one"), 0o644);
  }
  await f.write("one", "D"); await f.write("landed", "B"); await f.write("pending", "A");
  const steps = f.steps(change("landed", "A", "B"), change("pending", "A", "C"), change("one", "A", "B"));
  await assert.rejects(applySteps(steps, f.scope, f.store, { allowAlreadyWritten: true }), { name: "RestoreConflictError" });
  assert.equal(await f.read("pending"), "A"); assert.equal(await f.store.readJournal(), null);
  await assert.rejects(applyPreTurnDirtySteps(f.steps(change("one", "A", "B")), f.scope, f.store));
  assert.equal(await f.read("one"), "D"); assert.equal(await f.store.readJournal(), null);
});

test("a synthetic files-only root needs exact current allowlisting, even for the DONE part of a journal", async (t) => {
  const f = await fixture(t);
  const scope: Scope = { kind: "repo", workspaceRoot: f.dir, projects: [], rootFiles: ["README.txt", "notes"], skipped: [] };
  assert.ok(projectByRel(scope, ROOT_FILES_REL)); assert.deepEqual(scope.projects, []);
  const turn = { id: "t", seq: 1, projects: [{ project: ROOT_FILES_REL, files: [change("README.txt", "A", "B")], unavailablePaths: [] }] } as unknown as TurnRecord;
  const plan = stepsForTurn(turn, "redo", scope); await f.write("README.txt", "A");
  await applySteps(plan, scope, f.store); assert.equal(await f.read("README.txt"), "B");
  await f.write("notes", "A");
  const journal = { version: 2 as const, done: 1, ops: [op("README.txt", "A", "B"), op("notes", "A", "C")].map((o) => ({ ...o, project: ROOT_FILES_REL })) };
  await f.store.beginJournal(journal);
  scope.rootFiles = ["README.txt.bak", "notes"];
  assert.throws(() => stepsForTurn(turn, "redo", scope));
  await assert.rejects(recoverJournal(f.store, scope)); assert.equal(await f.read("notes"), "A");
  assert.deepEqual(await f.store.readJournal(), journal);
  turn.projects[0].project = "removed-project"; assert.throws(() => stepsForTurn(turn, "undo", scope));
});

test("new anchors require both trigger and final leaf; legacy records remain visible to diff", () => {
  const old = { id: "old", seq: 1, userEntryId: "trigger", finalLeafId: "end" } as TurnRecord;
  const fresh = { ...old, anchorVersion: 2 as const, id: "fresh", seq: 2 };
  const turns = [fresh, old];
  assert.deepEqual(appliedTurns(turns, new Set(["trigger"])), [old]);
  assert.deepEqual(appliedTurns(turns, new Set(["end"])), []);
  assert.deepEqual(appliedTurns(turns, new Set(["trigger", "end"])), [old, fresh]);
});
