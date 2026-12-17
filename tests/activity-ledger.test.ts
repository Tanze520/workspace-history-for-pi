import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { MAX_ACTIVITY_PATHS, publishActivity } from "../src/activity-ledger.ts";
import { StoreFiles } from "../src/store-fs.ts";
import { metadata } from "../src/store-lock.ts";
import { FileActivityConflict, Store, STORE_LIMITS } from "../src/store.ts";
import { sha256 } from "../src/util.ts";
import { git, tmpDir } from "./helpers/fixture.ts";

async function sandbox(t: TestContext, maxStateBytes?: number) {
  const root = await fs.realpath(await tmpDir("wsfp-ledger"));
  const state = path.join(root, ".private-state");
  const stores: Store[] = [];
  const make = (id: string) => {
    const store = new Store(state, id, { workspaceRoot: root, maxStateBytes });
    stores.push(store);
    return store;
  };
  t.after(async () => {
    try { await Promise.all(stores.map(s => s.close())); }
    finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  await git(root, "init", "-q");
  const a = make("reader-session"), b = make("writer-session");
  await a.openSession();
  return { root, state, make, a, b, ledger: path.join(state, "activity-ledger.bin"), name: (p: string) => path.join(root, p) };
}

const digest = (name: string) => sha256(process.platform === "win32" ? name.toLowerCase() : name);
const result = (...conflicts: string[]) => ({ conflicts, incomplete: false });

test("a real peer starts before and during capture, finishes first, and is pruned before a reader restart", { timeout: 15000 }, async t => {
  const { a, b, root, state, ledger, name, make } = await sandbox(t);
  const early = name("early-private"), late = name("late-private"), cancelled = name("cancelled-private"), own = name("own");
  const paths = [late, own, cancelled, late, early, name("untouched")];
  await a.trackFileActivity(own);
  await a.trackFileActivity(early);
  const before = await a.beginActivityWindow();
  const program = `
    import { once } from "node:events";
    import { promises as fs } from "node:fs";
    import { Store } from ${JSON.stringify(new URL("../src/store.ts", import.meta.url).href)};
    const [root, state, id, early, late, cancelled] = process.argv.slice(1);
    const s = new Store(state, id, { workspaceRoot: root });
    await s.openSession();
    await s.trackFileActivity(early);
    await s.trackFileActivity(cancelled);
    await s.withWorkspaceWrite(async () => { process.send("ready"); await once(process, "message"); });
    await s.trackFileActivity(late);
    await fs.writeFile(early, "peer content");
    await fs.writeFile(late, "peer content");
    await s.recordFileActivity([early, late, late]);
    await s.clearFileActivity();
    await s.close();
    process.exit(0);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", program, root, state, b.sessionId, early, late, cancelled],
    { cwd: root, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exit = once(child, "exit");
  try {
    assert.equal((await Promise.race([once(child, "message"), exit]))[0], "ready");
    const window = await a.beginActivityWindow();
    assert.deepEqual(window.active, new Set([digest(early), digest(cancelled)]));
    const cursor = { epoch: window.epoch, seq: window.seq };
    assert.deepEqual(await a.peerChangesSince(cursor, paths), result(cancelled, early));
    assert.deepEqual(await a.peerChangesSince(window, paths, true), result());
    await assert.rejects(a.assertFilesIdle([cancelled]), FileActivityConflict);
    assert.equal(await a.tryCleanupOldSessions(1), false);
    await assert.rejects(a.cleanupOldSessions(1), /lock busy/);
    await assert.rejects(a.trackFileActivity(late), /lock busy/);
    child.send("finish");
    await a.recordFileActivity([own]);
    assert.equal((await exit)[0], 0);
    assert.deepEqual(await a.fileActivity(paths), { sessions: 0, conflicts: [] });
    for (const start of [before, window, cursor]) {
      assert.deepEqual(await a.peerChangesSince(start, paths), result(late, cancelled, early));
      assert.deepEqual(await a.peerChangesSince(start, paths, true), result(late, early));
    }
    assert.equal(await a.tryCleanupOldSessions(1), true);
    await assert.rejects(fs.stat(b.sessionDir), { code: "ENOENT" });
    const after = await a.beginActivityWindow();
    await a.withWorkspaceWrite(() => a.recordFileActivity([early, own]));
    await a.recordFileActivity([early]);
    await a.close();
    const restarted = make(a.sessionId);
    await restarted.openSession();
    assert.deepEqual(await restarted.peerChangesSince(cursor, paths, true), result(late, early));
    assert.deepEqual(await restarted.peerChangesSince(after, paths), result());
    const bytes = await fs.readFile(ledger);
    for (const text of [root, "early-private", "peer content", a.sessionId, b.sessionId]) assert.equal(bytes.includes(text), false);
  } finally {
    if (child.exitCode === null && !child.signalCode) { child.kill("SIGKILL"); await exit; }
  }
});

test("cancellation, close and interrupted lease recovery leave overlap evidence but never a commit", async t => {
  const { a, b, state, root, name } = await sandbox(t);
  const x = name("shared");
  await b.openSession();
  await b.recordFileActivity([x]);
  const start = await a.beginActivityWindow();
  await b.trackFileActivity(x);
  await b.clearFileActivity();
  assert.deepEqual(await a.peerChangesSince(start, [x]), result(x));
  assert.deepEqual(await a.peerChangesSince(start, [x], true), result());
  await b.trackFileActivity(x);
  const active = await a.beginActivityWindow();
  await b.close();
  assert.deepEqual(await a.peerChangesSince({ epoch: active.epoch, seq: active.seq }, [x]), result(x));
  const program = `
    import { Store } from ${JSON.stringify(new URL("../src/store.ts", import.meta.url).href)};
    const [root, state, id, x] = process.argv.slice(1);
    const s = new Store(state, id, { workspaceRoot: root });
    await s.openSession();
    await s.trackFileActivity(x);
    process.exit(0);
  `;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", program, root, state, b.sessionId, x],
    { cwd: root, stdio: ["ignore", "ignore", "inherit"] });
  assert.equal((await once(child, "exit"))[0], 0);
  const { epoch, seq } = await a.beginActivityWindow();
  await b.recoverSessionLease();
  assert.deepEqual(await a.peerChangesSince({ epoch, seq }, [x]), result(x));
  assert.deepEqual(await a.peerChangesSince(start, [x], true), result());
});

test("concurrent batches preserve peer stamps across later self writes and validate the whole batch", async t => {
  const { a, b, make, name, state } = await sandbox(t);
  const c = make("third-session");
  await Promise.all([b.openSession(), c.openSession()]);
  const x = name("x"), y = name("y"), z = name("future");
  const start = await a.beginActivityWindow();
  await Promise.all([b.recordFileActivity([x]), c.recordFileActivity([y]), a.recordFileActivity([z])]);
  await a.recordFileActivity([x, y]);
  assert.deepEqual(await a.peerChangesSince(start, [x, y, z], true), result(x, y));
  const next = await a.beginActivityWindow();
  await assert.rejects(b.recordFileActivity([x, path.join(state, "internal")]));
  await assert.rejects(b.recordFileActivity([x, "relative"]));
  await assert.rejects(a.peerChangesSince(start, [name(".git/config")]));
  assert.deepEqual(await a.peerChangesSince(next, [x]), result());
  await b.recordFileActivity([x]);
  await c.recordFileActivity([x]);
  await a.recordFileActivity([x]);
  assert.deepEqual(await a.peerChangesSince(next, [x], true), result(x));
  await b.close();
  await assert.rejects(b.recordFileActivity([x]), /lease not open/);
  await assert.rejects(b.beginActivityWindow(), /lease not open/);
  await assert.rejects(b.peerChangesSince(next, [x]), /lease not open/);
});

test("bounded histories have exact independent low water marks", async t => {
  const { a, b, state, root, name, ledger } = await sandbox(t);
  await b.openSession();
  const old = name("evicted"), paths = Array.from({ length: MAX_ACTIVITY_PATHS }, (_, i) => name(`f${i}`));
  const before = await a.beginActivityWindow();
  await b.recordFileActivity([old]);
  const boundary = await a.beginActivityWindow();
  await b.recordFileActivity(paths);
  const kept = [paths.at(-1)!, paths[0]];
  assert.deepEqual(await a.peerChangesSince(before, [old, ...kept], true), { conflicts: kept, incomplete: true });
  assert.deepEqual(await a.peerChangesSince(boundary, [old, ...kept]), result(...kept));
  // Exercise a full attempt history in one locked batch rather than thousands of lease rewrites.
  const files = new StoreFiles(state, root, a.maxStateBytes);
  await metadata(files, () => publishActivity(files, b.sessionId, [old, ...paths].map(digest), "track"));
  assert.equal((await a.peerChangesSince(boundary, kept)).incomplete, true);
  assert.deepEqual(await a.peerChangesSince(boundary, kept, true), result(...kept));
  const fresh = await a.beginActivityWindow();
  assert.deepEqual(await a.peerChangesSince(fresh, kept), result());
  const full = (await fs.stat(ledger)).size;
  assert.ok(full <= STORE_LIMITS.smallMetadata);
  await b.recordFileActivity([old]);
  assert.equal((await fs.stat(ledger)).size, full);
  assert.deepEqual(await a.peerChangesSince(fresh, [old]), result(old));
});

test("missing, truncated, corrupt, oversized and structurally invalid evidence is never proof of safety", async t => {
  const { a, b, ledger, name } = await sandbox(t);
  await b.openSession();
  const x = name("x");
  await b.trackFileActivity(x);
  const window = await a.beginActivityWindow();
  const original = await fs.readFile(ledger);
  const flipped = Buffer.from(original), malformed = Buffer.from(original);
  flipped[60] ^= 1;
  malformed.writeBigUInt64BE(0n, 24);
  createHash("sha256").update(malformed.subarray(0, -32)).digest().copy(malformed, malformed.length - 32);
  try {
    for (const data of [original.subarray(0, -1), flipped, malformed, Buffer.alloc(STORE_LIMITS.smallMetadata + 1)]) {
      await fs.writeFile(ledger, data);
      assert.equal((await a.peerChangesSince(window, [x])).incomplete, true);
      assert.equal((await a.peerChangesSince(window, [x], true)).incomplete, true);
      await assert.rejects(a.beginActivityWindow(), /Invalid activity ledger/);
      await assert.rejects(b.clearFileActivity(), /Invalid activity ledger/);
      await assert.rejects(b.recordFileActivity([x]), /Invalid activity ledger/);
      await assert.rejects(a.assertFilesIdle([x]), FileActivityConflict);
    }
  } finally { await fs.writeFile(ledger, original); }
  const alias = name("unsafe-ledger-link");
  await fs.link(ledger, alias);
  try { await assert.rejects(b.recordFileActivity([x]), /Unsafe state file/); }
  finally { await fs.unlink(alias); }
  assert.equal((await a.peerChangesSince({ ...window, seq: window.seq + 1 }, [x])).incomplete, true);
  await fs.unlink(ledger);
  assert.equal((await a.peerChangesSince(window, [x])).incomplete, true);
  const next = await a.beginActivityWindow();
  assert.notEqual(next.epoch, window.epoch);
  await b.clearFileActivity();
  assert.equal((await a.peerChangesSince(window, [x], true)).incomplete, true);
  assert.deepEqual(await a.peerChangesSince(next, [x]), result(x));
});

test("failed atomic replacement cannot clear a lease or authorize a new tool", async t => {
  const { a, b, name, ledger } = await sandbox(t);
  await b.openSession();
  const x = name("held"), y = name("new");
  await b.trackFileActivity(x);
  const { epoch, seq } = await a.beginActivityWindow();
  const saved = await fs.readFile(ledger);
  const rename = fs.rename;
  const mock = t.mock.method(fs, "rename", async (...args: Parameters<typeof rename>) => {
    if (args[1] === ledger) throw new Error("ledger rename failure");
    return rename(...args);
  });
  try {
    await assert.rejects(b.clearFileActivity(), /ledger rename failure/);
    await assert.rejects(b.trackFileActivity(y), /ledger rename failure/);
    assert.deepEqual(await fs.readFile(ledger), saved);
    assert.deepEqual((await a.fileActivity([x, y])).conflicts, [x]);
  } finally { mock.mock.restore(); }
  await b.clearFileActivity();
  assert.deepEqual(await a.peerChangesSince({ epoch, seq }, [x, y]), result(x));
});

test("quota refuses registration, marks lost commits and still permits admitted completions", async t => {
  const { a, b, root, state, name, ledger } = await sandbox(t, 4096);
  const files = new StoreFiles(state, root, a.maxStateBytes);
  await b.openSession();
  const x = name("tracked"), y = name("committed"), z = name("denied");
  const before = await a.beginActivityWindow();
  await b.trackFileActivity(x);
  await b.recordFileActivity([y]);
  const charged = await a.stateUsage();
  assert.equal(charged, await new StoreFiles(state).stateUsage());
  await files.create(path.join(state, "filler"), Buffer.alloc(a.maxStateBytes - charged));
  const saved = await fs.readFile(ledger);
  await assert.rejects(b.trackFileActivity(z), /state quota exceeded/);
  assert.deepEqual(await fs.readFile(ledger), saved);
  assert.deepEqual((await a.fileActivity([x, z])).conflicts, [x]);
  await assert.rejects(b.recordFileActivity([z]), /state quota exceeded/);
  assert.deepEqual(await a.peerChangesSince(before, [x, y, z], true), { conflicts: [y], incomplete: true });
  assert.equal((await a.peerChangesSince(before, [z])).incomplete, true);
  const { epoch, seq } = await a.beginActivityWindow();
  await b.clearFileActivity();
  assert.deepEqual(await a.peerChangesSince({ epoch, seq }, [x]), result(x));
  assert.deepEqual(await a.peerChangesSince({ epoch, seq }, [x], true), result());
  assert.ok(await a.stateUsage() <= a.maxStateBytes);
});

test("try cleanup propagates corrupt state, busy lease guards and missing ownership", async t => {
  const { a, b, state } = await sandbox(t);
  await b.openSession();
  const lease = path.join(b.sessionDir, "lease.json");
  const marker = await fs.readFile(lease, "utf8");
  try {
    await fs.writeFile(lease, "broken");
    await assert.rejects(a.tryCleanupOldSessions(1), /Invalid session lease/);
    await fs.writeFile(lease, JSON.stringify({ ...JSON.parse(marker), status: "closed" }));
    await assert.rejects(a.tryCleanupOldSessions(1), /lock busy: .*lease\.lock/);
  } finally { await fs.writeFile(lease, marker); }
  await assert.rejects(a.tryCleanupOldSessions(0), /Invalid retainSessions/);
  await a.close();
  await assert.rejects(a.tryCleanupOldSessions(1), /lease not open/);
  await fs.writeFile(path.join(state, "workspace.lock"), "invalid");
  await assert.rejects(b.tryCleanupOldSessions(1), /Unsafe store lock/);
});
