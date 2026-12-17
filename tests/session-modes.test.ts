import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { readModePolicy, setModeFlag } from "../src/config.ts";
import { createHarness, Harness } from "./helpers/harness.ts";
import { makePlainGit, makeRepoWorkspace, read, write } from "./helpers/fixture.ts";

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

async function written(h: Harness, root: string, input: { path: string; content: string }) {
  await write(root, input.path, input.content);
  await h.fire("tool_result", { toolName: "write", toolCallId: "call", input, isError: false });
  await settle(h, false);
}

test("temporary mode grants and startup do not depend on an unrelated workspace writer", async t => {
  const { a, b, root, storage } = await pair(t);
  await a.state()!.store!.withWorkspaceWrite(async () => {
    await choose(b, "readonly");
    assert.equal(b.state()!.settings.mode, "readonly");
    await choose(b, "review");
    assert.equal(b.state()!.settings.mode, "review");
    await choose(b, "direct");
    assert.equal(b.state()!.settings.mode, "direct");
    const c = await createHarness({ cwd: root, sessionId: "third" });
    try { assert.equal(c.state()!.ready, true, c.state()!.reason); }
    finally { await c.fire("session_shutdown", {}); }
  });
  await assert.rejects(fs.stat(storage.configPath), { code: "ENOENT" });
});

test("undo dialog leaves other tools free; an in-session direct/readonly/direct cycle invalidates approval", async t => {
  const { a, b, root } = await pair(t);
  await a.runTurn("one", () => write(root, "a.c", "one"));
  await a.runTurn("question");
  let finished = false;
  t.mock.method(a.ctx.ui, "select", async () => {
    const input = await startWrite(b, "b.c");
    await written(b, root, input);
    await choose(a, "readonly");
    await choose(a, "direct");
    finished = true;
    return "确认撤销第 1 轮文件";
  }, { times: 1 });
  await a.command("undo", "--files-only");
  assert.equal(finished, true);
  assert.equal(await read(root, "a.c"), "one");
  assert.equal(await read(root, "b.c"), "peer");
  assert.equal(a.state()!.redo.length, 0);
});

for (const mode of ["direct", "review"] as const) {
  test(`completed peer writes stay excluded from ${mode} undo, selectors, tree sync and redo`, async t => {
    const { a, b, root } = await pair(t);
    await choose(a, mode);
    const mine = await startWrite(a, "a.c", "mine");
    await written(b, root, await startWrite(b, "b.c"));
    await written(a, root, mine);
    await a.command("workspace-history", "check");
    assert.match(a.log.at(-1)!.message, /工具匹配 1 · 已排除外部变化 1/);
    await a.command("undo", "--files-only --path=b.c --dry-run");
    assert.doesNotMatch(a.log.at(-1)!.message, /[0-9a-f]{64}/);
    for (const action of ["undo", "redo"]) {
      await a.command(action, "--files-only --dry-run");
      const plan = a.log.at(-1)!.message;
      assert.match(plan, /a\.c/);
      assert.doesNotMatch(plan, /(?:delete|create|replace) b\.c/);
      const digest = plan.match(/[0-9a-f]{64}/)?.[0];
      assert.ok(digest, plan);
      await a.command(action, mode === "direct" ? "--files-only" : "--files-only --apply=" + digest);
      assert.equal(await read(root, "a.c"), action === "undo" ? "int a;\n" : "mine");
      assert.equal(await read(root, "b.c"), "peer");
    }
    if (mode === "direct") {
      await a.ctx.navigateTree(a.state()!.turns[0].userEntryId);
      assert.equal(await read(root, "b.c"), "peer");
    }
  });
}

test("a read-only observation of a completed peer edit is neither writable nor an empty gap to skip", async t => {
  const { a, b, root } = await pair(t);
  await a.runTurn("older", () => write(root, "a.c", "older"));
  await a.fire("before_agent_start", { messageType: "user", prompt: "explain" });
  a.addUser("explain");
  await a.fire("tool_call", { toolName: "read", input: { path: "a.c" } });
  await written(b, root, await startWrite(b, "b.c"));
  await settle(a, false);
  a.choices.push("确认撤销第 1 轮文件");
  await a.command("undo", "--files-only");
  assert.equal(await read(root, "b.c"), "peer");
  assert.equal(await read(root, "a.c"), "older");
  assert.equal(a.state()!.turns.length, 1);
  assert.equal(a.state()!.observations[0].status, "external");
  assert.equal(a.state()!.redo.length, 0);
  await a.command("undo", "--conv-only");
  assert.equal(a.state()!.redo.at(-1)?.mode, "conv");
});

test("a peer's successful write of identical bytes after undo still invalidates the old redo", async t => {
  const { a, b, root } = await pair(t);
  await written(a, root, await startWrite(a, "a.c", "mine"));
  await a.command("undo", "--files-only");
  await written(b, root, await startWrite(b, "a.c", "int a;\n"));
  await a.command("redo");
  assert.equal(await read(root, "a.c"), "int a;\n");
  assert.equal(a.state()!.redo.length, 1);
});

test("completion after a real restore is visible to a concurrent shell turn", async t => {
  const { root, a, b } = await pair(t);
  await written(b, root, await startWrite(b, "a.c", "beta"));
  await a.runTurn("run script", async () => {
    await b.command("undo", "--files-only");
    assert.equal(await read(root, "a.c"), "int a;\n");
    await write(root, "own.c", "local");
  });
  await a.command("undo", "--files-only");
  assert.equal(await read(root, "a.c"), "int a;\n");
  await assert.rejects(read(root, "own.c"), { code: "ENOENT" });
});

test("a reviewed digest does not survive a local mode cycle", async t => {
  const { root, a } = await pair(t);
  await choose(a, "review");
  await written(a, root, await startWrite(a, "a.c", "alpha"));
  await a.command("undo", "--files-only --dry-run");
  const digest = a.log.at(-1)!.message.match(/[a-f0-9]{64}/)?.[0];
  assert.ok(digest);
  await choose(a, "direct");
  await choose(a, "review");
  await a.command("undo", "--files-only --apply=" + digest);
  assert.equal(await read(root, "a.c"), "alpha");
  assert.equal(a.state()!.redo.length, 0);
});

test("a shared path is never authorized by --path, --allow-mixed or tree sync", async t => {
  const { root, a, b } = await pair(t);
  const mine = await startWrite(a, "a.c", "alpha");
  await written(b, root, await startWrite(b, "a.c", "beta"));
  await written(a, root, mine);
  const turn = a.state()!.turns[0];
  assert.equal(turn.projects[0].files[0].attribution, "shared");
  await a.command("undo", "--files-only --path=a.c");
  assert.equal(await read(root, "a.c"), "alpha");
  await choose(a, "review");
  await a.command("undo", "--files-only --dry-run");
  assert.doesNotMatch(a.log.at(-1)!.message, /[a-f0-9]{64}/);
  await a.command("undo", "--files-only --allow-mixed --apply=" + "0".repeat(64));
  assert.equal(await read(root, "a.c"), "alpha");
  await choose(a, "direct");
  await a.ctx.navigateTree(turn.userEntryId);
  assert.equal(await read(root, "a.c"), "alpha");
  assert.equal(a.state()!.redo.length, 0);
});

test("a pure read observes an editor save without inventing a tool write", async t => {
  const { root, a } = await pair(t);
  await a.fire("before_agent_start", { messageType: "user", prompt: "read" });
  a.addUser("read");
  await a.fire("tool_call", { toolName: "read", input: { path: "a.c" } });
  await write(root, "a.c", "editor");
  await settle(a, false);
  await a.command("undo", "--files-only");
  assert.equal(a.state()!.turns.length, 0);
  assert.equal(await read(root, "a.c"), "editor");
});

test("two repo-root sessions keep identically named files in different projects separate", async t => {
  const { root } = await makeRepoWorkspace(["kernel", "frameworks/base"]);
  const open = (id: string) => createHarness({ cwd: root, sessionId: id });
  const a = await open("kernel"), b = await open("framework");
  t.after(async () => {
    await a.fire("session_shutdown", {});
    await b.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  });
  const original = await read(root, "kernel/main.c");
  const mine = await startWrite(a, "kernel/main.c", "kernel change");
  await written(b, root, await startWrite(b, "frameworks/base/main.c", "framework change"));
  await written(a, root, mine);
  await a.command("undo", "--files-only");
  assert.equal(await read(root, "kernel/main.c"), original);
  assert.equal(await read(root, "frameworks/base/main.c"), "framework change");
  await a.command("redo");
  assert.equal(await read(root, "kernel/main.c"), "kernel change");
  assert.equal(await read(root, "frameworks/base/main.c"), "framework change");
});
