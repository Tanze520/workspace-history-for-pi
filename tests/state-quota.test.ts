import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setEnabledFlag, resolveStorage } from "../src/config.ts";
import { Store } from "../src/store.ts";
import { StoreFiles } from "../src/store-fs.ts";
import type { RestoreJournal } from "../src/types.ts";

test("maxStateBytes accounts for configuration, logs, rescue and atomic replacements", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wsfp-state-quota-"));
  try {
    const storage = await resolveStorage(root, ".pi", { trusted: true });
    storage.settings.maxStateBytes = 8192;
    const store = new Store(storage.stateDir, "quota", {
      workspaceRoot: root,
      maxStoreBytes: 1024 * 1024,
      maxStateBytes: 8192,
    });
    await store.openSession();
    const initial = await store.stateUsage();

    await setEnabledFlag(storage, false);
    assert.ok(await store.stateUsage() > initial, "configuration must be charged to the total state budget");

    const rescue = await store.makeRescueDir();
    const files = new StoreFiles(storage.stateDir, undefined, store.maxStateBytes);
    await files.create(path.join(rescue, "original.txt"), "user data\n");
    const withRescue = await store.stateUsage();

    await store.appendAction({ kind: "checkout", status: "refused", project: ".", at: new Date().toISOString(), message: "x".repeat(2000) });
    const beforeOverflow = await store.stateUsage();
    assert.ok(beforeOverflow > withRescue);

    await assert.rejects(store.appendAction({
      kind: "checkout", status: "refused", project: ".", at: new Date().toISOString(), message: "y".repeat(8000),
    }), /Store state quota exceeded/);
    assert.ok(await store.stateUsage() >= beforeOverflow, "a failed admission may conservatively over-count metadata");
    assert.ok(await store.stateUsage() <= 8192);
    assert.ok((await fs.readFile(store.actionsPath, "utf8")).includes("x".repeat(2000)));
    assert.ok(!(await fs.readFile(store.actionsPath, "utf8")).includes("y".repeat(8000)));
    await store.close();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("quota rejection does not publish an empty journal and management close still succeeds", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wsfp-state-deny-"));
  try {
    const storage = await resolveStorage(root, ".pi", { trusted: true });
    const store = new Store(storage.stateDir, "quota-denied", { workspaceRoot: root, maxStateBytes: 4096 });
    await store.openSession();
    const journal: RestoreJournal = {
      version: 3, phase: "apply", txId: "too-large", done: 0,
      ops: [{ project: ".", path: "x".repeat(4000), abs: "", write: null, type: "file", expected: null }],
    };
    await assert.rejects(store.beginJournal(journal), /Store state quota exceeded/);
    await assert.rejects(fs.lstat(store.journalPath), { code: "ENOENT" });
    await store.close();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("concurrent accounting writers preserve every reservation", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wsfp-state-concurrent-"));
  try {
    const storage = await resolveStorage(root, ".pi", { trusted: true });
    const store = new Store(storage.stateDir, "accounting", { workspaceRoot: root, maxStateBytes: 65536 });
    await store.openSession();
    const files = [
      new StoreFiles(storage.stateDir, undefined, store.maxStateBytes),
      new StoreFiles(storage.stateDir, undefined, store.maxStateBytes),
    ];
    await Promise.all(Array.from({ length: 20 }, (_, index) =>
      files[index % 2].create(path.join(storage.stateDir, `entry-${index}`), `payload-${index}`)));
    const accounted = await store.stateUsage();
    await files[0].reconcileStateUsage();
    assert.equal(accounted, await store.stateUsage());
    await store.close();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
