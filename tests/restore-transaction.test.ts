import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { appliedTurns, applyPreTurnDirtySteps, applySteps, projectByRel, recoverJournal, stepsForTurn } from "../src/restore.ts";
import { Store, STORE_LIMITS } from "../src/store.ts";
import { ROOT_FILES_REL, type FileChange, type FileOp, type PlanStep, type RestoreJournal, type Scope, type TurnRecord } from "../src/types.ts";
import { sha256 } from "../src/util.ts";
import { git } from "./helpers/fixture.ts";

const bytes = (s: string) => ({ sha256: sha256(s), size: Buffer.byteLength(s) });
const state = (s: string) => ({ sha256: sha256(s), type: "file" as const, mode: 0o644 });
const change = (p: string, a: string, b: string): FileChange => ({ path: p, before: bytes(a), after: bytes(b),
  beforeSource: "snapshot", beforeType: "file", afterType: "file", modeBefore: 0o644, modeAfter: 0o644, binary: false });
const op = (p: string, a: string, b: string): FileOp => ({ project: ".", path: p, abs: "", expected: state(a), write: bytes(b), type: "file", mode: 0o644 });

/** Crash injection at the Store boundary; all workspace reads, staging and replacements are real. */
async function fixture(t: TestContext, beforeCleanup?: () => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wsfp-restore-tx-"));
  t.after(async () => {
    try { await beforeCleanup?.(); } finally { await fs.rm(dir, { recursive: true, force: true }); }
  });
  await git(dir, "init", "-q");
  const project = { root: dir, rel: ".", key: "local" };
  const scope: Scope = { kind: "git", workspaceRoot: dir, projects: [project], skipped: [] };
  let journal: RestoreJournal | null = null;
  const progress: number[] = [];
  const blobs = new Map(["A", "B", "C", "D", "link", "other"].map((b) => [sha256(b), Buffer.from(b)]));
  const store = {
    async withWorkspaceWrite<T>(fn: () => Promise<T>) { return fn(); },
    async assertFilesIdle() {},
    async recordFileActivity() {},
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

async function durableFixture(t: TestContext) {
  let store: Store;
  const f = await fixture(t, async () => { await store?.close(); });
  const open = () => new Store(path.join(f.dir, ".private-state"), "restore-link", { workspaceRoot: f.dir });
  store = open();
  await store.openSession();
  for (const b of f.blobs.values()) await store.putBlob(b);
  return { ...f, get store() { return store; }, async restart() {
    await store.close(); store = open(); await store.openSession();
  } };
}

const creation = (name: string): FileChange => ({ ...change(name, "A", "B"), before: null });

function interruptCleanup(t: TestContext, count = 1) {
  const unlink = fs.unlink.bind(fs), failure = new Error("injected unlink failure");
  t.mock.method(fs, "unlink", async (file: Parameters<typeof unlink>[0]) => {
    if (path.basename(String(file)).startsWith(".wsfp-restore-") && count-- > 0) throw failure;
    return unlink(file);
  });
  return failure;
}

test("v2 reopens a linked creation, preflights all paths, and survives interruption after temporary unlink", async (t) => {
  const f = await durableFixture(t);
  const abs = path.join(f.dir, "new"), sibling = ".wsfp-restore-01234567-1234-4567-89ab-0123456789ab";
  await f.write(sibling, "user"); await f.write("later", "A");
  interruptCleanup(t);
  await assert.rejects(applySteps(f.steps(creation("new"), change("later", "A", "C")), f.scope, f.store), /injected unlink/);
  const j = (await f.store.readJournal())!, p = j.pendingLink!;
  assert.equal(j.done, 0); assert.equal(p.index, 0); assert.equal(p.phase, "apply"); assert.equal(p.txId, j.txId);
  const tmp = path.join(f.dir, p.tmp), st = await fs.lstat(abs, { bigint: true });
  assert.equal(st.nlink, 2n); assert.equal(st.ino, (await fs.lstat(tmp, { bigint: true })).ino);
  assert.equal(p.ino, String(st.ino)); assert.equal(p.dev, String(st.dev)); assert.equal(p.sha256, sha256("B"));
  for (const patch of [{ txId: "foreign" }, { index: 1 }, { tmp: `../${p.tmp}` }, { sha256: sha256("C") },
    { phase: "compensating" as const }, { ino: "01" }, { ino: String(st.ino + 1n) }]) {
    await assert.rejects(f.store.writeJournal({ ...j, pendingLink: { ...p, ...patch } }));
  }
  for (const done of [0, 2]) await assert.rejects(f.store.writeJournal({ ...j, done, pendingLink: undefined }), /mismatch/);
  await f.restart();
  await f.write("later", "external"); await assert.rejects(recoverJournal(f.store, f.scope));
  assert.equal((await fs.lstat(abs)).nlink, 2); await f.write("later", "A");
  const unlink = fs.unlink.bind(fs);
  t.mock.method(fs, "unlink", async (file: Parameters<typeof unlink>[0]) => {
    await unlink(file); if (file === tmp) throw new Error("interrupted after unlink");
  });
  await assert.rejects(recoverJournal(f.store, f.scope), /interrupted after unlink/);
  assert.equal((await fs.lstat(abs)).nlink, 1); assert.deepEqual(await f.store.readJournal(), j);
  await f.restart();
  await fs.rename(abs, abs + ".held"); await f.write("new", "B");
  await assert.rejects(recoverJournal(f.store, f.scope)); // Same bytes and mode, wrong inode.
  await fs.rename(abs + ".held", abs);
  await recoverJournal(f.store, f.scope);
  assert.equal(await f.read("new"), "B"); assert.equal(await f.read("later"), "C");
  assert.equal(await f.read(sibling), "user"); assert.equal(await f.store.readJournal(), null);
});

test("legacy v2 assigns an id under the lease before link and reuses only the recorded staged inode", async (t) => {
  const f = await durableFixture(t), abs = path.join(f.dir, "new");
  await f.store.beginJournal({ version: 2, done: 0, ops: [{ ...op("new", "A", "B"), expected: null }] });
  const link = fs.link.bind(fs);
  let attempts = 0;
  t.mock.method(fs, "link", async (...args: Parameters<typeof link>) => {
    if (args[1] !== abs) return link(...args);
    const j: RestoreJournal = JSON.parse(await fs.readFile(f.store.journalPath, "utf8"));
    assert.ok(j.txId); assert.equal(j.pendingLink?.txId, j.txId); assert.equal(j.pendingLink?.tmp, path.basename(String(args[0])));
    if (++attempts === 1) throw new Error("before link");
    await link(...args); throw new Error("after link");
  });
  await assert.rejects(recoverJournal(f.store, f.scope), /before link/);
  const p = (await f.store.readJournal())!.pendingLink!, tmp = path.join(f.dir, p.tmp);
  await assert.rejects(fs.lstat(abs), { code: "ENOENT" }); assert.equal((await fs.lstat(tmp)).nlink, 1);
  await f.restart();
  await fs.rename(tmp, tmp + ".held"); await f.write(p.tmp, "B");
  await assert.rejects(recoverJournal(f.store, f.scope)); assert.equal(await f.read(p.tmp), "B");
  await fs.rename(tmp + ".held", tmp);
  await assert.rejects(recoverJournal(f.store, f.scope), /after link/);
  await f.restart(); await recoverJournal(f.store, f.scope);
  assert.equal(attempts, 2); assert.equal(String((await fs.lstat(abs, { bigint: true })).ino), p.ino);
  assert.equal((await fs.lstat(abs)).nlink, 1); await assert.rejects(fs.lstat(tmp), { code: "ENOENT" });
});

test("process exit directly after the workspace link resumes v3 forward, without running cleanup", async (t) => {
  const f = await durableFixture(t), abs = path.join(f.dir, "new");
  await f.store.close();
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import { promises as fs } from 'node:fs';
    import { Store } from ${JSON.stringify(new URL("../src/store.ts", import.meta.url).href)};
    import { applySteps } from ${JSON.stringify(new URL("../src/restore.ts", import.meta.url).href)};
    const scope = ${JSON.stringify(f.scope)};
    const store = new Store(${JSON.stringify(f.store.stateDir)}, 'restore-link', { workspaceRoot: scope.workspaceRoot });
    await store.openSession();
    const link = fs.link;
    fs.link = async (from, to) => { await link(from, to); if (to === ${JSON.stringify(abs)}) process.exit(39); };
    await applySteps(${JSON.stringify(f.steps(creation("new")))}, scope, store, { compensateOnFailure: true });
  `], { encoding: "utf8", timeout: 10000 });
  assert.equal(child.status, 39, child.stderr); assert.equal((await fs.lstat(abs)).nlink, 2);
  await f.store.recoverSessionLease(); await f.store.openSession();
  const j = (await f.store.readJournal())!;
  assert.equal(j.phase, "apply"); assert.equal(j.pendingLink?.index, 0);
  const tmp = path.join(f.dir, j.pendingLink!.tmp);
  await fs.rename(abs, abs + ".held"); await fs.rename(tmp, tmp + ".held");
  await assert.rejects(recoverJournal(f.store, f.scope)); assert.deepEqual(await f.store.readJournal(), j);
  await fs.rename(abs + ".held", abs); await fs.rename(tmp + ".held", tmp);
  await recoverJournal(f.store, f.scope);
  assert.equal(await f.read("new"), "B"); assert.equal((await fs.lstat(abs)).nlink, 1);
  await assert.rejects(fs.lstat(tmp), { code: "ENOENT" });
  assert.equal(await f.store.readJournal(), null);
});

test("v3 compensation discards a verified unlinked stage after a lost journal acknowledgement", async (t) => {
  const f = await durableFixture(t), persist = f.store.writeJournal.bind(f.store);
  const failure = new Error("lost acknowledgement");
  let tmp = "";
  t.mock.method(f.store, "writeJournal", async (j: RestoreJournal) => {
    await persist(j);
    if (j.phase === "apply" && j.pendingLink) {
      tmp = path.join(f.dir, j.pendingLink.tmp);
      throw failure;
    }
  });
  await assert.rejects(applySteps(f.steps(creation("new")), f.scope, f.store, { compensateOnFailure: true }), { cause: failure });
  assert.ok(tmp); await assert.rejects(fs.lstat(tmp), { code: "ENOENT" });
  await assert.rejects(f.read("new"), { code: "ENOENT" }); assert.equal(await f.store.readJournal(), null);
});

for (const restart of [false, true]) test(`v3 rolls back a linked creation ${restart ? "after restart" : "immediately"}`, async (t) => {
  const f = await durableFixture(t), abs = path.join(f.dir, "new");
  await f.write("first", "A"); const failure = interruptCleanup(t, restart ? 2 : 1);
  await assert.rejects(applySteps(f.steps(change("first", "A", "C"), creation("new")), f.scope, f.store,
    { compensateOnFailure: true }), restart ? failure : { cause: failure });
  if (restart) {
    await f.restart();
    const j = (await f.store.readJournal())!;
    assert.equal(j.phase, "compensating"); assert.equal(j.pendingLink?.phase, "apply"); assert.equal(j.pendingLink?.index, 1);
    await fs.link(abs, abs + ".extra"); await assert.rejects(recoverJournal(f.store, f.scope));
    assert.equal((await fs.lstat(abs)).nlink, 3); assert.equal(await f.read("first"), "C");
    await fs.unlink(abs + ".extra"); await recoverJournal(f.store, f.scope);
  }
  assert.equal(await f.read("first"), "A"); await assert.rejects(fs.lstat(abs), { code: "ENOENT" });
  assert.equal(await f.store.readJournal(), null);
});

for (const progressed of [false, true]) test(`v3 resumes a reverse symlink creation with done=${Number(progressed)}`, async (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlink hard links");
  const f = await durableFixture(t), abs = path.join(f.dir, "old");
  await f.write("link", "D"); await fs.symlink("link", abs);
  const persist = f.store.writeJournal.bind(f.store);
  t.mock.method(f.store, "writeJournal", async (j: RestoreJournal) => {
    if (j.phase === "apply" && j.done === 1) {
      if (progressed) await persist(j);
      throw new Error("interrupted progress");
    }
    await persist(j);
  });
  interruptCleanup(t);
  await assert.rejects(applySteps(f.steps({ ...change("old", "link", "B"), beforeType: "symlink", after: null }),
    f.scope, f.store, { compensateOnFailure: true }), /injected unlink/);
  await f.restart();
  const j = (await f.store.readJournal())!, p = j.pendingLink!;
  assert.equal(j.done, Number(progressed)); assert.equal(p.phase, "compensating"); assert.equal(p.index, 0);
  assert.equal(p.type, "symlink"); assert.equal(p.sha256, sha256("link")); assert.equal((await fs.lstat(abs)).nlink, 2);
  await recoverJournal(f.store, f.scope);
  assert.equal(await fs.readlink(abs), "link"); assert.equal(await f.read("link"), "D"); assert.equal((await fs.lstat(abs)).nlink, 1);
  await assert.rejects(fs.lstat(path.join(f.dir, p.tmp)), { code: "ENOENT" }); assert.equal(await f.store.readJournal(), null);
});

test("recovery refuses unproven pairs, tampering, extra names, replaced leaves and redirected parents", async (t) => {
  const f = await fixture(t), dir = path.join(f.dir, "sub"), abs = path.join(dir, "new");
  interruptCleanup(t);
  await assert.rejects(applySteps(f.steps(creation("sub/new")), f.scope, f.store), /injected unlink/);
  const j = (await f.store.readJournal())!, p = j.pendingLink!, tmp = path.join(dir, p.tmp);
  const refuse = async () => {
    await assert.rejects(recoverJournal(f.store, f.scope));
    await fs.lstat(tmp); await fs.lstat(abs);
  };
  await f.store.writeJournal({ ...j, pendingLink: undefined }); await refuse();
  await f.store.writeJournal(j);
  await fs.link(abs, abs + ".extra"); await refuse(); await fs.unlink(abs + ".extra");
  await fs.writeFile(abs, "C"); await refuse(); await fs.writeFile(abs, "B");
  if (process.platform !== "win32") {
    await fs.chmod(tmp, 0o755); await refuse(); await fs.chmod(tmp, 0o644);
    await fs.rename(dir, dir + ".held"); await fs.symlink(dir + ".held", dir); await refuse();
    await fs.unlink(dir); await fs.rename(dir + ".held", dir);
  }
  await fs.rename(tmp, tmp + ".held"); await fs.writeFile(tmp, "B"); await refuse();
  await fs.rename(abs, abs + ".held"); await fs.link(tmp, abs); await refuse();
  assert.equal((await fs.lstat(tmp)).nlink, 2); assert.deepEqual(await f.store.readJournal(), j);
  await fs.rename(abs + ".held", abs); await fs.rename(tmp + ".held", tmp);
  await recoverJournal(f.store, f.scope);
  await fs.link(abs, tmp);
  await assert.rejects(applySteps(f.steps(change("sub/new", "B", "C")), f.scope, f.store));
  assert.equal((await fs.lstat(abs)).nlink, 2); assert.equal(await f.store.readJournal(), null);
});

test("a new hard link immediately after cleanup blocks progress and is never removed by recovery", async (t) => {
  const f = await fixture(t), abs = path.join(f.dir, "new"), extra = abs + ".extra";
  const unlink = fs.unlink.bind(fs);
  t.mock.method(fs, "unlink", async (file: Parameters<typeof unlink>[0]) => {
    await unlink(file);
    if (path.basename(String(file)).startsWith(".wsfp-restore-")) await fs.link(abs, extra);
  });
  await assert.rejects(applySteps(f.steps(creation("new")), f.scope, f.store), { name: "RestoreConflictError" });
  const j = (await f.store.readJournal())!;
  assert.equal(j.done, 0); assert.ok(j.pendingLink);
  await assert.rejects(recoverJournal(f.store, f.scope));
  assert.equal((await fs.lstat(extra)).nlink, 2); await fs.unlink(extra);
  await recoverJournal(f.store, f.scope); assert.equal((await fs.lstat(abs)).nlink, 1);
});

test("journal admission budgets the extra durable write for each creation before publishing", async (t) => {
  const f = await durableFixture(t);
  const ops = Array.from({ length: 600 }, (_, i) => ({ ...op(String(i), "A", "B"), expected: null, abs: "x".repeat(250) }));
  const j: RestoreJournal = { version: 2, txId: "budget", done: 0, ops };
  assert.ok(Buffer.byteLength(JSON.stringify(j)) * (ops.length + 1) < STORE_LIMITS.journalProgressIO);
  await assert.rejects(f.store.beginJournal(j), /progress I\/O/);
  assert.equal(await f.store.readJournal(), null);
});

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
