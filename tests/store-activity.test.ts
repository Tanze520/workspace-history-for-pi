import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { FileActivityConflict, Store, STORE_LIMITS, type StoreOptions } from "../src/store.ts";
import { git, tmpDir } from "./helpers/fixture.ts";

async function sandbox(t: TestContext, options: StoreOptions = {}) {
  const root = await fs.realpath(await tmpDir("wsfp-activity"));
  const state = path.join(root, ".private-state");
  const stores: Store[] = [];
  const make = (id: string) => {
    const store = new Store(state, id, { workspaceRoot: root, ...options });
    stores.push(store);
    return store;
  };
  t.after(async () => {
    try { await Promise.all(stores.map(s => s.close())); }
    finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  await git(root, "init", "-q");
  const a = make("a"), b = make("b");
  await Promise.all([a.openSession(), b.openSession()]);
  return { root, state, a, b, make, lease: path.join(a.sessionDir, "lease.json") };
}

test("only requested peer paths conflict; the open lease contains unique digests, not names or content", async t => {
  const { a, b, root, lease, make } = await sandbox(t);
  const x = path.join(root, "private-target"), y = path.join(root, "sub", "future"), z = path.join(root, "other");
  await fs.writeFile(x, "private-content");
  const names = await fs.readdir(a.sessionDir);
  assert.deepEqual(await b.fileActivity([]), { sessions: 1, conflicts: [] });
  const observer = make("observer");
  await observer.openSession();
  const initial = await a.stateUsage();
  await Promise.all([a.trackFileActivity(x), a.trackFileActivity(y), a.trackFileActivity(x)]);
  assert.deepEqual(await fs.readdir(a.sessionDir), names);
  const raw = await fs.readFile(lease, "utf8");
  assert.doesNotMatch(raw, /private-target|private-content|future|wsfp-activity/);
  const hashes: string[] = JSON.parse(raw).activity;
  assert.equal(new Set(hashes).size, 2);
  assert.equal(hashes.length, 2);
  for (const hash of hashes) assert.match(hash, /^[0-9a-f]{64}$/);
  assert.ok(await a.stateUsage() > initial);
  await a.assertFilesIdle([x, y]);
  await b.assertFilesIdle([z]);
  assert.deepEqual(await b.fileActivity([z, y, y]), { sessions: 2, conflicts: [y] });
  assert.deepEqual(await b.fileActivity([y, x]), { sessions: 2, conflicts: [y, x] });
  await assert.rejects(b.assertFilesIdle([x, x, z]), e => e instanceof FileActivityConflict && e.count === 1 && !e.message.includes(x));
  await b.trackFileActivity(x); // Ordinary edits may overlap.
  assert.deepEqual(await observer.fileActivity([x, z]), { sessions: 2, conflicts: [x] });
  await assert.rejects(a.assertFilesIdle([x]), FileActivityConflict);
  await a.clearFileActivity();
  await b.assertFilesIdle([x, y]);
  await assert.rejects(a.assertFilesIdle([x]), FileActivityConflict);
  await b.clearFileActivity();
  assert.equal(await a.stateUsage(), initial);
  assert.equal(JSON.parse(await fs.readFile(lease, "utf8")).activity, undefined);
  const stat = t.mock.method(fs, "lstat");
  await a.clearFileActivity();
  assert.equal(stat.mock.callCount(), 0);
  stat.mock.restore();
});

test("registration queues with settlement, respects a foreign writer and journal, and drains on close", async t => {
  const { root, a, b, lease, make } = await sandbox(t);
  const x = path.join(root, "x"), y = path.join(root, "y");
  await Promise.all([a.trackFileActivity(x), a.clearFileActivity(), a.trackFileActivity(y), b.trackFileActivity(x)]);
  assert.deepEqual(await b.fileActivity([x, y]), { sessions: 1, conflicts: [y] });
  await a.withWorkspaceWrite(async () => {
    await a.assertFilesIdle([y]);
    await a.trackFileActivity(y);
    await assert.rejects(b.trackFileActivity(y), /lock busy/);
    await a.assertFilesIdle([y]);
  });
  await b.beginJournal({ version: 2, txId: "pending", done: 0, ops: [] });
  await assert.rejects(a.trackFileActivity(x), /pending restore/);
  await b.clearJournal("pending");
  await Promise.all([a.trackFileActivity(x), a.close()]);
  assert.deepEqual(await b.fileActivity([x, y]), { sessions: 0, conflicts: [] });
  const closed = JSON.parse(await fs.readFile(lease, "utf8"));
  assert.equal(closed.status, "closed");
  assert.equal(closed.activity, undefined);
  await assert.rejects(a.trackFileActivity(x), /lease not open/);
  await assert.rejects(a.fileActivity([]), /lease not open/);
  await a.openSession();
  await b.assertFilesIdle([x, y]);
  await a.close();
  assert.deepEqual(await b.cleanupOldSessions(1), ["a"]);
  await b.close();
  assert.deepEqual(await make("offline").collectGarbage(), { removed: 0, bytes: 0 });
});

test("unsafe names, linked ancestors and a revoked capture guard cannot publish activity", async t => {
  let allowed = true;
  const { a, b, root, state } = await sandbox(t, { guardCapture: async () => { if (!allowed) throw new Error("revoked"); } });
  const link = path.join(root, "alias");
  await fs.symlink(state, link, "junction");
  for (const p of ["relative", root, root + "/sub/../x", path.join(root, "..", "escape"), path.join(state, "internal"),
    path.join(root, ".git", "config"), path.join(root, ".repo", "project.list"), path.join(root, ".pi", "state", "x"),
    path.join(link, "x"), path.join(root, "a\0b")]) {
    await assert.rejects(a.trackFileActivity(p));
    await assert.rejects(b.assertFilesIdle([p]));
  }
  const x = path.join(root, "x"), alias = path.join(root, "second-name");
  await assert.rejects(a.trackFileActivity(link), /Unsafe file activity target/);
  await fs.writeFile(x, "data");
  await fs.link(x, alias);
  await assert.rejects(a.trackFileActivity(x), /Unsafe file activity target/);
  await fs.unlink(alias);
  await a.trackFileActivity(x);
  allowed = false;
  await assert.rejects(a.trackFileActivity(x), /revoked/);
  await a.clearFileActivity();
  await b.assertFilesIdle([x]);
});

test("legacy markers are readable; corrupt, oversized, unbound or missing leases never imply idle", async t => {
  const { a, b, root, state, lease } = await sandbox(t);
  const x = path.join(root, "x");
  await fs.mkdir(path.join(state, "sessions", "legacy"));
  const raw = await fs.readFile(lease, "utf8"), marker = JSON.parse(raw);
  assert.equal(marker.activity, undefined);
  assert.deepEqual(await b.fileActivity([x]), { sessions: 1, conflicts: [] });
  const hash = "a".repeat(64);
  const excessive = Array.from({ length: 4097 }, (_, i) => i.toString(16).padStart(64, "0"));
  try {
    for (const activity of [null, hash, [[hash]], ["z".repeat(64)], [hash, hash], excessive]) {
      await fs.writeFile(lease, JSON.stringify({ ...marker, activity }));
      await assert.rejects(b.fileActivity([]), /Invalid session lease activity/);
      await assert.rejects(b.assertFilesIdle([x]), /Invalid session lease activity/);
    }
    await fs.writeFile(lease, "not JSON");
    await assert.rejects(b.fileActivity([]), /Invalid session lease/);
    await fs.writeFile(lease, JSON.stringify({ ...marker, status: "closed" }));
    await assert.rejects(b.fileActivity([]), /lock busy/);
    await fs.writeFile(lease, JSON.stringify({ ...marker, guard: "wrong" }));
    await assert.rejects(a.trackFileActivity(x), /Invalid session lease/);
    await assert.rejects(b.fileActivity([]), /Invalid session lease/);
    await fs.writeFile(lease, Buffer.alloc(STORE_LIMITS.smallMetadata + 1));
    await assert.rejects(b.assertFilesIdle([x]), /size limit exceeded/);
    await fs.unlink(lease);
    await assert.rejects(b.fileActivity([]), /Incomplete session lease/);
  } finally { await fs.writeFile(lease, raw); }
});

test("quota denial preserves all prior registrations and does not block settlement", async t => {
  const { root, a, b } = await sandbox(t, { maxStateBytes: 2048 });
  const initial = await a.stateUsage();
  const paths = Array.from({ length: 16 }, (_, i) => path.join(root, String(i)));
  const accepted: string[] = [];
  await assert.rejects(async () => {
    for (const p of paths) { await a.trackFileActivity(p); accepted.push(p); }
  }, /state quota exceeded/);
  assert.ok(accepted.length > 0);
  assert.deepEqual((await b.fileActivity(paths)).conflicts, accepted);
  await a.clearFileActivity();
  assert.equal(await a.stateUsage(), initial);
  await b.assertFilesIdle(paths);
});

test("process death and age do not clear activity; only offline guard recovery does", { timeout: 15000 }, async t => {
  const { a, b, make, root, state } = await sandbox(t);
  await b.close();
  const x = path.join(root, "x"), y = path.join(root, "y"), owner = make("child");
  const lease = path.join(owner.sessionDir, "lease.json");
  const program = `
    import { once } from "node:events";
    import { Store } from ${JSON.stringify(new URL("../src/store.ts", import.meta.url).href)};
    const [root, state, x] = process.argv.slice(1);
    const s = new Store(state, "child", { workspaceRoot: root });
    await s.openSession();
    await s.trackFileActivity(x);
    await s.withWorkspaceWrite(async () => { process.send("locked"); await once(process, "message"); });
    process.exit(0); // Deliberately omit close.
  `;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", program, root, state, x],
    { cwd: root, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exit = once(child, "exit");
  try {
    assert.equal((await Promise.race([once(child, "message"), exit]))[0], "locked");
    await assert.rejects(a.trackFileActivity(y), /lock busy/);
    await assert.rejects(owner.recoverSessionLease(), /lock busy/);
    assert.deepEqual(await a.fileActivity([y, x]), { sessions: 1, conflicts: [x] });
    child.send("exit");
    assert.equal((await exit)[0], 0);
  } finally { if (child.exitCode === null && !child.signalCode) { child.kill("SIGKILL"); await exit; } }
  const marker = JSON.parse(await fs.readFile(lease, "utf8"));
  await fs.writeFile(lease, JSON.stringify({ ...marker, at: 1 }));
  await fs.utimes(lease, new Date(1), new Date(1));
  await assert.rejects(a.withWorkspaceWrite(() => a.assertFilesIdle([x])), FileActivityConflict);
  await assert.rejects(owner.openSession(), /active or interrupted/);
  await owner.recoverSessionLease();
  assert.equal(JSON.parse(await fs.readFile(lease, "utf8")).activity, undefined);
  assert.deepEqual(await a.fileActivity([x]), { sessions: 0, conflicts: [] });
});
