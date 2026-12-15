import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { makeNonGit, makeRepoWorkspace, write } from "./helpers/fixture.ts";
import { Harness, createHarness, type Harness as H } from "./helpers/harness.ts";
import { undoLabels } from "../src/ui.ts";

async function setup(hasUI = false): Promise<{ root: string; core: string; h: H }> {
  const ws = await makeRepoWorkspace(["app/core", "app/tools"]);
  const core = path.join(ws.root, "app/core");
  const h = await createHarness({ cwd: ws.root, hasUI, settings: { treeRestore: true } });
  assert.ok(h.state()!.ready, h.state()!.reason);
  return { root: ws.root, core, h };
}

const read = (core: string, rel = "main.c") => fs.readFile(path.join(core, rel), "utf8");
const logs = (h: H) => h.log.map((l) => l.message).join("\n");
/** Ignore custom markers appended after the last conversation entry. */
function lastMessageLeaf(h: H): string {
  const b = h.branch(h.leafId).filter((e) => e.type !== "custom");
  return b.at(-1)?.id ?? "";
}

test("/undo --with-conversation（独占恢复）= 文件 + 对话：叶子移到提示词前，原提示词回填，文件恢复", async () => {
  const { core, h } = await setup();
  await h.runTurn("edit", () => write(core, "main.c", "changed\n"));
  const turn = h.state()!.turns[0];
  await h.command("undo", "--with-conversation");
  assert.equal(lastMessageLeaf(h), turn.beforeLeafId, "对话回退到提示词前（之后只挂了 wsfp:redo 锚点）");
  assert.equal(h.branch(h.leafId).some((e) => e.id === turn.userEntryId), false);
  assert.equal(h.editorText, "edit");
  assert.equal(await read(core), "int app_core;\n");
  assert.equal(h.state()!.redo[0].mode, "files+conv");
});

test("/undo --conv-only 只回退对话；/redo 回到轮末叶子", async () => {
  const { core, h } = await setup();
  await h.runTurn("edit", () => write(core, "main.c", "changed\n"));
  const turn = h.state()!.turns[0];
  await h.command("undo", "--conv-only");
  assert.equal(lastMessageLeaf(h), turn.beforeLeafId);
  assert.equal(await read(core), "changed\n", "文件未动");
  await h.command("redo");
  assert.equal(h.branch(h.leafId).some((e) => e.id === turn.userEntryId), true, "对话回到轮末");
  assert.equal(await read(core), "changed\n");
  assert.equal(h.state()!.redo.length, 0);
});

test("/undo --files-only：文件恢复、对话不动；再 /undo 跳过该轮；/redo 重做文件", async () => {
  const { core, h } = await setup();
  await h.runTurn("edit", () => write(core, "main.c", "changed\n"));
  await h.command("undo", "--files-only");
  assert.equal(h.branch(h.leafId).some((e) => e.id === h.state()!.turns[0].userEntryId), true, "对话不动");
  assert.equal(await read(core), "int app_core;\n");
  await h.command("undo", "--files-only");
  assert.match(logs(h), /没有可撤销的 agent 操作/);
  await h.command("redo");
  assert.equal(await read(core), "changed\n");
});

test("/diff 显示文件列表与行数；/diff n 越界给出提示", async () => {
  const { core, h } = await setup();
  await h.runTurn("edit", async () => {
    await write(core, "main.c", "changed\n");
    await write(core, "new.txt", "n\n");
  });
  await h.command("diff");
  assert.match(logs(h), /第 1 轮：edit/);
  assert.match(logs(h), /app\/core\/main\.c\s+\[修改\] \(\+1 -1\)/);
  assert.match(logs(h), /app\/core\/new\.txt\s+\[新增\] \(\+1 -0\)/);
  await h.command("diff", "2");
  assert.match(logs(h), /只有 1 个带文件改动的操作/);
  await h.command("diff", "abc");
  assert.match(logs(h), /用法：\/diff \[n\]/);
});

test("/diff 在 TUI 下可进入查看器（选择文件 → custom 被调用）", async () => {
  const { core, h } = await setup(true);
  await h.runTurn("edit", () => write(core, "main.c", "changed\n"));
  let customCalled = 0;
  h.ctx.ui.custom = async <T>() => {
    customCalled++;
    return undefined as T;
  };
  h.choices.push("1. app/core/main.c  [修改] (+1 -1) [来源未知]");
  await h.command("diff");
  assert.equal(customCalled, 1);
});

test("根目录散文件：/diff、撤销菜单、dry-run 里都显示为相对工作区根目录的路径，不带 [root] 前缀", async () => {
  const ws = await makeRepoWorkspace(["app/core"]);
  const h = await createHarness({ cwd: ws.root, settings: { rootFiles: ["Readme.txt"] } });
  try {
    assert.ok(h.state()!.ready, h.state()!.reason);
    await h.runTurn("edit", () => write(ws.root, "Readme.txt", "changed\n"));
    await h.command("diff");
    assert.match(logs(h), /\d+\. Readme\.txt\s+\[修改\]/);
    await h.command("undo", "--dry-run");
    assert.match(logs(h), /replace Readme\.txt\n/);
    assert.doesNotMatch(logs(h), /\[root\]/);
    await h.command("undo"); // TUI-less harness: files only
    assert.equal(await fs.readFile(path.join(ws.root, "Readme.txt"), "utf8"), "workspace\n");
  } finally {
    await h.fire("session_shutdown", {});
    await fs.rm(ws.root, { recursive: true, force: true });
  }
});

test("/workspace-history 非法参数给出用法", async () => {
  const { h } = await setup();
  await h.command("workspace-history", "enable");
  assert.match(logs(h), /用法：\/workspace-history settings\|status\|recover（撤销、重做、看差异直接用 \/undo \/redo \/diff/);
});

test("/undo、/redo、/diff 默认注册；/workspace-history undo|redo|diff 长名已移除并给出用法", async () => {
  const ws = await makeRepoWorkspace(["app/core"]);
  const core = path.join(ws.root, "app/core");
  const h = await createHarness({ cwd: ws.root, useCompatibilityDefaults: false });
  try {
    assert.deepEqual([...h.commands.keys()].sort(), ["diff", "redo", "undo", "workspace-history"]);
    await h.runTurn("edit", () => write(core, "main.c", "changed\n"));
    await h.command("diff");
    assert.match(logs(h), /第 1 轮：edit/);
    await h.command("undo", "--dry-run");
    assert.match(logs(h), /文件恢复 dry-run/);
    for (const args of ["undo --dry-run", "redo", "diff"]) {
      await h.command("workspace-history", args);
      assert.match(logs(h).split("\n").at(-1)!, /用法：\/workspace-history settings\|status\|recover/, args);
    }
    assert.doesNotMatch(logs(h), /改名/);
  } finally {
    await h.fire("session_shutdown", {});
    await fs.rm(ws.root, { recursive: true, force: true });
  }
});

test("其他扩展也注册 /undo 时本扩展照样注册，并提示 pi 给本扩展改成的名字", async () => {
  const ws = await makeRepoWorkspace(["app/core"]);
  const core = path.join(ws.root, "app/core");
  const h = await createHarness({ cwd: ws.root, useCompatibilityDefaults: false, otherCommands: ["undo"] });
  try {
    assert.ok(h.commands.has("undo"), "不跳过、不让位");
    assert.match(logs(h), /pi 已把本扩展的改名为 \/undo:2/);
    assert.doesNotMatch(logs(h), /\/diff:\d|\/redo:\d/, "没撞名的命令照常");
    await h.runTurn("edit", () => write(core, "main.c", "changed\n"));
    await h.command("undo", "--dry-run");
    assert.match(logs(h), /文件恢复 dry-run/);
  } finally {
    await h.fire("session_shutdown", {});
    await fs.rm(ws.root, { recursive: true, force: true });
  }
});

test("TUI 下 /undo 弹三选一；取消则什么都不做", async () => {
  const { core, h } = await setup(true);
  await h.runTurn("edit", () => write(core, "main.c", "changed\n"));
  const turn = h.state()!.turns[0];
  h.choices.push(undoLabels().cancel);
  await h.command("undo");
  assert.equal(h.branch(h.leafId).some((e) => e.id === turn.userEntryId), true, "对话未回退");
  assert.equal(await read(core), "changed\n");
  assert.equal(h.state()!.redo.length, 0);
});

test("非 git 目录：不可用提示，命令不崩溃", async () => {
  const { root } = await makeNonGit();
  const h = await createHarness({ cwd: root });
  assert.equal(h.state()!.ready, false);
  assert.match(h.state()!.reason!, /不是 git 仓库/);
  await h.runTurn("edit");
  await h.command("undo");
  assert.match(logs(h), /不可用：.*不是 git 仓库/);
  await h.command("diff");
  await h.command("workspace-history", "status");
  assert.match(logs(h), /不可用/);
});

test("重启后从 turns.jsonl 与锚点恢复历史与 redo 栈", async () => {
  const { root, core, h } = await setup();
  await h.runTurn("edit", () => write(core, "main.c", "changed\n"));
  await h.command("undo", "--files-only");
  await h.fire("session_shutdown", {});
  const h2 = new Harness({ cwd: root });
  h2.entries.push(...h.entries);
  h2.leafId = h.leafId;
  await h2.start();
  assert.equal(h2.state()!.turns.length, 1);
  assert.equal(h2.state()!.redo.length, 1, "redo 栈来自锚点");
  await h2.command("redo");
  assert.equal(await read(core), "changed\n");
  assert.equal(h2.state()!.redo.length, 0);
});
