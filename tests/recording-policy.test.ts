import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { promisify } from "node:util";
import { test, type TestContext } from "node:test";
import { makePlainGit, write } from "./helpers/fixture.ts";
import { createHarness } from "./helpers/harness.ts";
import { sha256 } from "../src/util.ts";

async function sessions(t: TestContext) {
  const { root } = await makePlainGit();
  const a = await createHarness({ cwd: root, sessionId: "capture", useCompatibilityDefaults: false });
  const b = await createHarness({ cwd: root, sessionId: "settings", useCompatibilityDefaults: false, mode: "rpc", hasUI: true });
  t.after(async () => {
    await a.fire("session_shutdown", {});
    await b.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  });
  const toggle = async (enabled: boolean) => {
    b.choices.push("记录", enabled ? "开启" : "关闭");
    await b.command("workspace-history", "settings");
    assert.equal(b.state()!.enabled, enabled);
  };
  const store = a.state()!.store!;
  const stored = (s: string) => store.blobExists({ sha256: sha256(s), size: Buffer.byteLength(s) });
  return { root, a, toggle, store, stored };
}

test("switching off in another session stops new observations before any Git queries or blob reads", async (t) => {
  const { a, root, toggle, stored } = await sessions(t);
  await toggle(false);
  await write(root, "a.c", "private-before");
  const begin = t.mock.method(a.state()!.capture!, "beginBefore");
  await a.runTurn("not recorded", () => write(root, "a.c", "private-after"));
  assert.equal(begin.mock.callCount(), 0);
  assert.equal(a.state()!.enabled, false);
  assert.equal(await stored("private-before"), false);
  assert.equal(await stored("private-after"), false);
  assert.deepEqual(a.anchors, []);
  await toggle(true);
  await a.runTurn("allowed", () => write(root, "a.c", "public"));
  assert.equal(a.state()!.turns.length, 1);
  assert.equal(await stored("public"), true);
});

for (const reenable of [false, true]) {
  test(`a turn spanning revocation cannot publish its result (re-enable: ${reenable})`, async (t) => {
    const { a, root, toggle, stored } = await sessions(t);
    await a.runTurn("private", async () => {
      await write(root, "a.c", "not-for-history");
      await toggle(false);
      if (reenable) await toggle(true);
    });
    assert.equal(a.state()!.turns.length, 0);
    assert.deepEqual(a.anchors, []);
    assert.equal(await stored("not-for-history"), false);
  });
}

test("revocation after sampling but before blob admission cannot publish the sampled content", async (t) => {
  const { a, root, toggle, store, stored } = await sessions(t);
  const put = store.putBlob.bind(store);
  store.putBlob = async data => {
    if (data.toString() === "revoked") await toggle(false);
    return put(data);
  };
  await a.runTurn("stop before put", () => write(root, "a.c", "revoked"));
  assert.equal(await stored("revoked"), false);
  assert.equal((await store.loadTurns()).length, 0);
  assert.deepEqual(a.anchors, []);
});

test("the ledger checks the recording epoch again inside its metadata lock", async (t) => {
  const { a, root, toggle, store } = await sessions(t);
  const append = store.appendTurn.bind(store);
  store.appendTurn = async turn => {
    await toggle(false); await toggle(true);
    return append(turn);
  };
  await a.runTurn("late revoke", () => write(root, "a.c", "captured-before-off"));
  assert.deepEqual(await store.loadTurns(), []);
  assert.deepEqual(a.anchors, []);
});

test("an independent process switching recording off invalidates the in-flight turn", async (t) => {
  const { a, root, stored } = await sessions(t);
  const harness = new URL("./helpers/harness.ts", import.meta.url).href;
  const disable = `
    import {createHarness} from ${JSON.stringify(harness)};
    const h = await createHarness({cwd: process.cwd(), sessionId: "worker", useCompatibilityDefaults: false, mode: "rpc", hasUI: true});
    try {
      h.choices.push("记录", "关闭");
      await h.command("workspace-history", "settings");
      if (h.state()?.enabled !== false) throw Error("failed to disable recording");
    } finally { await h.fire("session_shutdown", {}); }
  `;
  await a.runTurn("disable externally", async () => {
    await write(root, "a.c", "not-published");
    await promisify(execFile)(process.execPath, ["--input-type=module", "-e", disable], { cwd: root, timeout: 15000 });
  });
  assert.equal(await stored("not-published"), false);
  assert.deepEqual(a.anchors, []);
  await a.command("workspace-history", "status");
  assert.match(a.log.at(-1)!.message, /关闭/);
});

test("a revoked workspace trust decision prevents fresh capture", async (t) => {
  const { a, root, stored } = await sessions(t);
  a.opts.trusted = false;
  await a.runTurn("not trusted", () => write(root, "a.c", "untrusted"));
  assert.equal(await stored("untrusted"), false);
  assert.deepEqual(a.anchors, []);
});
