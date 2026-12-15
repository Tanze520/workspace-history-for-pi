import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { constants as F, promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { StoreFiles } from "../src/store-fs.ts";
import { Store } from "../src/store.ts";
import type { RestoreJournal } from "../src/types.ts";

const journal: RestoreJournal = {
  version: 3, phase: "apply", txId: "first", done: 0,
  ops: [{ project: ".", path: "x", abs: "", type: "file", write: null, expected: null }],
};
const line = JSON.stringify(journal);
const full = Object.assign(new Error("injected short write"), { code: "ENOSPC" });

async function sandbox(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wsfp-journal-"));
  const state = path.join(root, "state");
  const store = new Store(state, "owner", { workspaceRoot: root });
  const peer = new Store(state, "peer", { workspaceRoot: root });
  t.after(async () => {
    try { await Promise.all([store.close(), peer.close()]); }
    finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  await store.openSession();
  return { root, store, peer };
}

function injectStage(t: TestContext, store: Store, inject: (h: FileHandle) => void) {
  const open = fs.open;
  return t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
    const h = await open(...args);
    const [file, flags] = args;
    if (typeof file === "string" && path.dirname(file) === store.sessionDir && typeof flags === "number" && (flags & F.O_EXCL)) inject(h);
    return h;
  });
}

function shortWrite(t: TestContext, store: Store) {
  return injectStage(t, store, h => {
    t.mock.method(h, "writeFile", async () => { await h.write(line.slice(0, 13)); throw full; });
  });
}

test("13-byte ENOSPC on either first write leaves no journal, no charge and no workspace pin", async t => {
  const { store, peer } = await sandbox(t);
  const names = await fs.readdir(store.sessionDir);
  const usage = await store.stateUsage();
  const fault = shortWrite(t, store);
  await assert.rejects(store.beginJournal(journal), error => error === full);
  await assert.rejects(store.writeJournal(journal), error => error === full);
  fault.mock.restore();
  assert.equal(await store.readJournal(), null);
  assert.deepEqual(await fs.readdir(store.sessionDir), names);
  assert.equal(await store.stateUsage(), usage);
  await peer.openSession();
  await peer.withWorkspaceWrite(async () => {});
  await store.beginJournal(journal);
  await store.clearJournal(journal.txId);
});

test("sync and read-back failures never reach link, even for valid but different JSON", async t => {
  const { store } = await sandbox(t);
  const usage = await store.stateUsage();
  const link = t.mock.method(fs, "link");
  for (const [what, message] of [["sync", /injected sync/], ["truncated", /Invalid restore journal/], ["changed", /digest mismatch/]] as const) {
    const fault = injectStage(t, store, h => {
      if (what === "sync") t.mock.method(h, "sync", async () => { throw new Error("injected sync"); });
      else t.mock.method(h, "writeFile", async () => { await h.write(what === "truncated" ? line.slice(0, 13) : line.replace("first", "other")); });
    });
    await assert.rejects(store.beginJournal(journal), message);
    fault.mock.restore();
    assert.equal(await store.readJournal(), null);
    assert.equal(await store.stateUsage(), usage);
  }
  assert.equal(link.mock.callCount(), 0);
});

test("a competing creator wins at the kernel publication point without being replaced or deleted", async t => {
  const { store } = await sandbox(t);
  const usage = await store.stateUsage();
  const winner = line.replace("first", "other");
  const link = fs.link;
  let tmp = "";
  t.mock.method(fs, "link", async (...args: Parameters<typeof fs.link>) => {
    tmp = String(args[0]);
    assert.equal(path.dirname(tmp), store.sessionDir);
    assert.equal(args[1], store.journalPath);
    assert.equal(await fs.readFile(tmp, "utf8"), line);
    await fs.writeFile(store.journalPath, winner, { flag: "wx" });
    return link(...args);
  });
  await assert.rejects(store.writeJournal(journal), { code: "EEXIST" });
  assert.equal(await fs.readFile(store.journalPath, "utf8"), winner);
  await assert.rejects(fs.lstat(tmp), { code: "ENOENT" });
  assert.equal(await store.stateUsage(), usage);
});

test("exclusive stage open never unlinks an existing name on EEXIST", async t => {
  const { store } = await sandbox(t);
  const usage = await store.stateUsage();
  const open = fs.open;
  let tmp = "";
  const collision = t.mock.method(fs, "open", async (...args: Parameters<typeof fs.open>) => {
    const [file, flags] = args;
    if (typeof file === "string" && path.dirname(file) === store.sessionDir && typeof flags === "number" && (flags & F.O_EXCL)) {
      tmp = file;
      await fs.writeFile(file, "not our stage", { flag: "wx" });
    }
    return open(...args);
  });
  try { await assert.rejects(store.beginJournal(journal), { code: "EEXIST" }); }
  finally { collision.mock.restore(); }
  assert.equal(await fs.readFile(tmp, "utf8"), "not our stage");
  assert.equal(await store.readJournal(), null);
  assert.equal(await store.stateUsage(), usage);
});

test("failed publication never discards or refunds a stage changed under its name", async t => {
  const { store } = await sandbox(t);
  const usage = await store.stateUsage();
  let tmp = "";
  t.mock.method(fs, "link", async (...args: Parameters<typeof fs.link>) => {
    tmp = String(args[0]);
    await fs.writeFile(tmp, "changed by another writer");
    throw new Error("injected link failure");
  });
  await assert.rejects(store.beginJournal(journal), /injected link failure/);
  assert.equal(await fs.readFile(tmp, "utf8"), "changed by another writer");
  assert.equal(await store.readJournal(), null);
  assert.equal(await store.stateUsage(), usage + Buffer.byteLength(line));
});

test("secondary cleanup failure preserves ENOSPC; offline GC can reclaim a full reservation", async t => {
  const { store } = await sandbox(t);
  const large = { ...journal, ops: [{ ...journal.ops[0], path: "x".repeat(512) }] };
  const usage = await store.stateUsage();
  const fault = shortWrite(t, store);
  const unlink = fs.unlink;
  let tmp = "";
  const blocked = t.mock.method(fs, "unlink", async (file: Parameters<typeof fs.unlink>[0]) => {
    if (path.dirname(String(file)) !== store.sessionDir) return unlink(file);
    tmp = String(file);
    throw new Error("injected cleanup failure");
  });
  await assert.rejects(store.beginJournal(large), error => error === full);
  fault.mock.restore(); blocked.mock.restore();
  assert.equal(await fs.readFile(tmp, "utf8"), line.slice(0, 13));
  assert.equal(await store.stateUsage(), usage + Buffer.byteLength(JSON.stringify(large)));
  assert.equal(await store.readJournal(), null);
  await store.close();
  const unknown = path.join(store.sessionDir, ".wsfp-tmp-00000000-0000-4000-8000-000000000000");
  await fs.writeFile(unknown, "unreviewed");
  await assert.rejects(store.collectGarbage(), /Unreviewed session metadata/);
  assert.equal((await fs.stat(tmp)).size, 13);
  await fs.unlink(unknown);
  const alias = path.join(store.stateDir, "unexpected-link");
  await fs.link(tmp, alias);
  await assert.rejects(store.collectGarbage(), /Unsafe journal stage/);
  assert.equal((await fs.lstat(tmp)).nlink, 2);
  await fs.unlink(alias);
  const offline = new Store(store.stateDir, "gc", { maxStateBytes: await store.stateUsage() });
  await offline.collectGarbage();
  await assert.rejects(fs.lstat(tmp), { code: "ENOENT" });
  assert.equal(await store.stateUsage(), await new StoreFiles(store.stateDir).stateUsage());
});

test("process exit immediately after link: recover the exact pair once without releasing the journal charge", async t => {
  const { root, store } = await sandbox(t);
  await store.close();
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import { promises as fs } from 'node:fs';
    import { Store } from ${JSON.stringify(new URL("../src/store.ts", import.meta.url).href)};
    const s = new Store(${JSON.stringify(store.stateDir)}, 'owner', { workspaceRoot: ${JSON.stringify(root)} });
    await s.openSession();
    const link = fs.link;
    fs.link = async (from, to) => { await link(from, to); if (to === s.journalPath) process.exit(37); };
    await s.beginJournal(${line});
  `], { encoding: "utf8", timeout: 10000 });
  assert.equal(child.status, 37, child.stderr);
  const st = await fs.lstat(store.journalPath);
  assert.equal(st.nlink, 2);
  await assert.rejects(new StoreFiles(store.stateDir).read(store.journalPath), /Unsafe state file/);
  await store.recoverSessionLease();
  await store.openSession();
  const charged = await store.stateUsage();
  assert.deepEqual(await store.readJournal(), journal);
  assert.deepEqual(await store.readJournal(), journal);
  const after = await fs.lstat(store.journalPath);
  assert.equal(after.ino, st.ino); assert.equal(after.nlink, 1);
  assert.equal(await store.stateUsage(), charged);
  await store.clearJournal(journal.txId);
  assert.equal(await store.stateUsage(), charged - Buffer.byteLength(line));
});

async function interrupted(t: TestContext, store: Store, j: RestoreJournal) {
  const link = fs.link;
  let tmp = "";
  const fault = t.mock.method(fs, "link", async (...args: Parameters<typeof fs.link>) => {
    tmp = String(args[0]);
    await link(...args);
    throw new Error("ambiguous link result");
  });
  await assert.rejects(store.beginJournal(j), /ambiguous link result/);
  fault.mock.restore();
  return tmp;
}

test("GC completes a published pair before marking its blob, never treating it as abandoned", async t => {
  const { store } = await sandbox(t);
  const ref = await store.putBlob(Buffer.from("pinned"));
  const j = { ...journal, ops: [{ ...journal.ops[0], write: ref }] };
  const usage = await store.stateUsage();
  const tmp = await interrupted(t, store, j);
  assert.equal(await store.stateUsage(), usage + Buffer.byteLength(JSON.stringify(j)));
  await store.close();
  assert.equal((await store.collectGarbage()).removed, 0);
  assert.deepEqual(await store.readJournal(), j);
  await assert.rejects(fs.lstat(tmp), { code: "ENOENT" });
  assert.equal((await store.getBlob(ref)).toString(), "pinned");
});

test("unexpected links, unrelated inodes and altered content are never repaired", async t => {
  const { root, store } = await sandbox(t);
  const tmp = await interrupted(t, store, journal);
  const outside = path.join(root, "unrelated");
  await fs.link(tmp, outside);
  await assert.rejects(store.readJournal(), /Unsafe state file/);
  assert.equal((await fs.lstat(tmp)).nlink, 3);
  await fs.unlink(tmp);
  await fs.writeFile(tmp, line);
  await assert.rejects(store.readJournal(), /Unsafe state file/);
  assert.equal(await fs.readFile(tmp, "utf8"), line);
  await fs.unlink(tmp); await fs.rename(outside, tmp);
  const wrong = tmp.slice(0, -1) + (tmp.endsWith("0") ? "1" : "0");
  await fs.rename(tmp, wrong);
  await assert.rejects(store.readJournal(), /Unsafe state file/);
  await fs.rename(wrong, tmp);
  await fs.writeFile(tmp, line.replace("first", "other"));
  await assert.rejects(store.readJournal(), /digest mismatch/);
  await fs.writeFile(tmp, line.slice(0, 13));
  await assert.rejects(store.readJournal(), /Invalid restore journal/);
  assert.equal((await fs.lstat(tmp)).nlink, 2);
  await fs.unlink(tmp);
  await assert.rejects(store.readJournal(), /Invalid restore journal/);
  await assert.rejects(store.beginJournal(journal), /already exists/);
  await assert.rejects(store.clearJournal(journal.txId), /Invalid restore journal/);
  assert.equal(await fs.readFile(store.journalPath, "utf8"), line.slice(0, 13));
});
