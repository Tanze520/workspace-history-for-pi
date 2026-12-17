import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { readModePolicy, setModeFlag } from "../src/config.ts";
import { createHarness, Harness } from "./helpers/harness.ts";
import { makePlainGit, read, write } from "./helpers/fixture.ts";

async function pair(t: TestContext) {
  const { root } = await makePlainGit();
  const open = (sessionId: string) => createHarness({ cwd: root, sessionId, mode: "rpc", hasUI: true, settings: { treeRestore: true } });
  const a = await open("alpha"), b = await open("beta");
  t.after(async () => {
    await a.fire("session_shutdown", {});
    await b.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  });
  const storage = a.state()!.storage!;
  assert.equal(storage.configPath, b.state()!.storage!.configPath);
  return { root, a, b, storage };
}

async function choose(h: Harness, value: "direct" | "review" | "readonly" | "default", shared = false) {
  const labels = { direct: "direct（直接执行）", review: "review（审查后写入）", readonly: "readonly（只读）",
    default: shared ? "default（按 settings.json）" : "default（继承工作区默认）" };
  h.choices.push(shared ? "工作区默认模式" : "当前会话模式", labels[value]);
  await h.command("workspace-history", "settings");
  assert.deepEqual(h.choices, []);
}

test("mode: independent session overrides never touch config, even across repeated changes", async t => {
  const { a, b, root, storage } = await pair(t);
  await choose(a, "review", true);
  const before = await fs.readFile(storage.configPath);
  await a.runTurn("edit", () => write(root, "a.c", "agent"));
  const leaf = a.leafId;
  await choose(b, "readonly");
  for (let i = 0; i < 4; i++) {
    for (const value of ["direct", "readonly", "review", "default"] as const) {
      await choose(a, value);
      assert.equal(a.state()!.settings.mode, value === "default" ? "review" : value);
      assert.equal(b.state()!.settings.mode, "readonly");
      assert.equal(a.leafId, leaf);
      assert.deepEqual(await fs.readFile(storage.configPath), before);
    }
  }
  await choose(a, "direct");
  await a.command("undo", "--files-only");
  assert.equal(await read(root, "a.c"), "int a;\n");
  await choose(a, "readonly");
  await a.command("redo");
  assert.equal(a.state()!.redo.length, 1);
  await choose(a, "direct");
  await a.command("redo");
  assert.equal(await read(root, "a.c"), "agent");
  assert.equal((await fs.readdir(a.state()!.store!.sessionDir)).some(n => n.includes("config")), false);
  await a.command("workspace-history", "status");
  assert.match(a.log.at(-1)!.message, /工作区默认：review.*当前会话：direct/);
  assert.match(a.status!, /direct\*/);
});

test("mode: reloading the same session drops only the override, not its file history", async t => {
  const { a, root } = await pair(t);
  await choose(a, "readonly", true);
  await choose(a, "direct");
  await a.runTurn("edit", () => write(root, "a.c", "agent"));
  await a.fire("session_shutdown", {});
  const resumed = new Harness(a.opts);
  resumed.entries.push(...a.entries);
  resumed.leafId = a.leafId;
  await resumed.start();
  try {
    assert.equal(resumed.state()!.sessionMode, undefined);
    assert.equal(resumed.state()!.settings.mode, "readonly");
    assert.equal(resumed.state()!.turns.length, 1);
    await resumed.command("undo", "--files-only");
    assert.equal(await read(root, "a.c"), "agent");
  } finally { await resumed.fire("session_shutdown", {}); }
});

test("mode: external direct/readonly/direct invalidates inherited grants even when the value matches", async t => {
  const { a, b, root, storage } = await pair(t);
  await a.runTurn("edit", () => write(root, "a.c", "agent"));
  await choose(b, "readonly", true);
  const first = await readModePolicy(storage.configPath);
  await choose(b, "direct", true);
  assert.notEqual((await readModePolicy(storage.configPath)).epoch, first.epoch);
  await a.command("undo", "--files-only");
  assert.equal(await read(root, "a.c"), "agent");
  assert.equal(a.state()!.modePaused, true);
  await a.command("workspace-history", "status");
  assert.match(a.log.at(-1)!.message, /已暂停继承写入/);
  a.confirms.push(false);
  await choose(a, "default");
  assert.equal(a.state()!.settings.mode, "readonly");
  await choose(a, "default");
  await a.command("undo", "--files-only");
  assert.equal(await read(root, "a.c"), "int a;\n");
});

test("mode: an explicit local choice survives default changes, but cannot bypass file permission revocation", async t => {
  const { a, b, root } = await pair(t);
  await choose(a, "direct");
  await choose(b, "review", true);
  await a.command("workspace-history", "status");
  assert.equal(a.state()!.settings.mode, "direct");
  assert.equal(a.state()!.defaultMode, "review");
  await a.runTurn("edit", () => write(root, "a.c", "agent"));
  await write(root, path.join(".pi", "settings.json"), JSON.stringify({ workspaceHistoryForPi: { fileRestore: false } }));
  await a.command("undo", "--files-only");
  assert.equal(await read(root, "a.c"), "agent");
  assert.match(a.log.at(-1)!.message, /权限范围已变更/);
});

test("mode: stale inherited selection cannot be confirmed by changing the default while the dialog is open", async t => {
  const { a, storage } = await pair(t);
  await choose(a, "readonly");
  t.mock.method(a.ctx.ui, "confirm", async () => {
    await setModeFlag(storage, "review");
    return true;
  });
  await choose(a, "default");
  assert.equal(a.state()!.settings.mode, "readonly");
  assert.equal((await readModePolicy(storage.configPath)).mode, "review");
});

async function startWrite(h: Harness, file: string, data = "peer") {
  await h.fire("before_agent_start", { messageType: "user", prompt: "edit file" });
  h.addUser("edit file");
  const input = { path: file, content: data };
  const result = await h.fire("tool_call", { toolName: "write", toolCallId: "call", input });
  assert.equal(result, undefined, JSON.stringify(result));
  return input;
}

async function settle(h: Harness, aborted = true) {
  h.addAssistant();
  await h.fire("agent_settled", { aborted });
  await h.runtime.whenSettled(h.ctx);
}

test("live peer edits block only overlapping file restores and do not move the conversation", async t => {
  const { a, b, root } = await pair(t);
  await a.runTurn("one", () => write(root, "a.c", "agent"));
  const leaf = a.leafId;
  await startWrite(b, "a.c");
  await a.command("workspace-history", "check");
  assert.match(a.log.at(-1)!.message, /其他会话正在使用 1 个/);
  await a.command("undo", "--files-only --dry-run");
  assert.match(a.log.at(-1)!.message, /其他会话正在使用 1 个/);
  for (const args of ["--with-conversation", "--files-only"]) {
    await a.command("undo", args);
    assert.match(a.log.at(-1)!.message, /其他会话正在使用/);
    assert.equal(a.leafId, leaf);
    assert.equal(await read(root, "a.c"), "agent");
    assert.equal(await a.state()!.store!.readJournal(), null);
  }
  await settle(b);
  await startWrite(b, "other.c");
  await a.command("undo", "--files-only");
  assert.equal(await read(root, "a.c"), "int a;\n");
  await settle(b);
  await startWrite(b, "a.c");
  await a.command("redo");
  assert.match(a.log.at(-1)!.message, /其他会话正在使用/);
  assert.equal(a.state()!.redo.length, 1);
  await settle(b);
  await a.command("redo");
  assert.equal(await read(root, "a.c"), "agent");
});

test("an overlapping write cannot be promoted to tool-matched if the other turn finishes first", async t => {
  const { a, b, root } = await pair(t);
  await startWrite(b, "a.c");
  const input = await startWrite(a, "a.c", "one");
  await settle(b);
  await write(root, input.path, input.content);
  await a.fire("tool_result", { toolName: "write", toolCallId: "call", input, isError: false });
  await settle(a, false);
  assert.equal(a.state()!.turns[0].projects[0].files[0].origin, "mixed");
  await a.command("undo", "--files-only --safe-only");
  assert.equal(await read(root, "a.c"), "one");
});

test("a new default blocks stale tree sync; an explicit session grant still checks active editors", async t => {
  const { a, b, root } = await pair(t);
  await a.runTurn("one", () => write(root, "a.c", "one"));
  await a.runTurn("two", () => write(root, "a.c", "two"));
  const [one, two] = a.state()!.turns;
  await choose(b, "readonly", true);
  await a.ctx.navigateTree(one.finalLeafId);
  assert.equal(await read(root, "a.c"), "two");
  assert.equal(a.state()!.settings.mode, "readonly");
  await a.ctx.navigateTree(two.finalLeafId);
  await choose(a, "direct");
  await startWrite(b, "a.c");
  await a.ctx.navigateTree(one.finalLeafId);
  assert.equal(a.leafId, one.finalLeafId);
  assert.equal(await read(root, "a.c"), "two");
  assert.match(a.log.at(-1)!.message, /其他会话正在使用/);
  await settle(b);
});
