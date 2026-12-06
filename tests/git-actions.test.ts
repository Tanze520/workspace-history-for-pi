import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { git, makeRepoWorkspace, write } from "./helpers/fixture.ts";
import { Harness, createHarness, type Harness as H } from "./helpers/harness.ts";

async function setup(): Promise<{ root: string; core: string; h: H }> {
  const ws = await makeRepoWorkspace(["app/core", "app/tools"]);
  const core = path.join(ws.root, "app/core");
  const h = await createHarness({ cwd: ws.root });
  assert.ok(h.state()!.ready, h.state()!.reason);
  return { root: ws.root, core, h };
}

/** 在同一工作区/同一会话上换一个 TUI 宿主（复用状态目录与 turns.jsonl） */
async function asTUI(root: string, h: H, choices: string[], confirms: boolean[] = []): Promise<H> {
  const ui = new Harness({ cwd: root, hasUI: true, choices, confirms });
  ui.entries.push(...h.entries);
  ui.leafId = h.leafId;
  await ui.fire("session_start", { cwd: root });
  return ui;
}

const head = (core: string) => git(core, "rev-parse", "--abbrev-ref", "HEAD").then((s) => s.trim());
const sha = (core: string) => git(core, "rev-parse", "HEAD").then((s) => s.trim());
const read = (core: string, rel: string) => fs.readFile(path.join(core, rel), "utf8");
const logs = (h: H) => h.log.map((l) => l.message).join("\n");

test("[4] 完整流程：checkout -b + 编辑 + add + commit → 文件、分支指针、暂存区、提交全部回退", async () => {
  const { core, h } = await setup();
  const master = await sha(core);
  const idxBefore = await git(core, "ls-files", "-s", "-z");
  await h.runTurn("feature work", async () => {
    await git(core, "checkout", "-q", "-b", "feature");
    await write(core, "main.c", "on feature\n");
    await write(core, "added.txt", "a\n");
    await git(core, "add", "-A");
    await git(core, "commit", "-qm", "work");
  });
  const pt = h.state()!.turns[0].projects[0];
  assert.equal(pt.headMoved, true);
  assert.equal(pt.commitsCreated, 1);
  assert.equal(pt.stagingChanged, true);
  await h.command("undo", "--git"); // 非 TUI：--git 才执行 git 动作（自动确认）
  assert.equal(await head(core), "master");
  assert.equal(await sha(core), master);
  assert.equal(await read(core, "main.c"), "int app_core;\n");
  await assert.rejects(fs.access(path.join(core, "added.txt")));
  assert.equal(await git(core, "ls-files", "-s", "-z"), idxBefore, "暂存区恢复到轮前");
  assert.equal((await git(core, "rev-parse", "feature")).trim(), master, "feature 分支的提交被 reset --soft 撤销");
  assert.equal(h.state()!.redo.length, 1);
  assert.match(logs(h), /撤销提交：已撤销 1 个提交/);
  assert.match(logs(h), /切回原分支：已切回 master/);
  assert.match(logs(h), /恢复暂存区：暂存区已恢复/);
  const journal = await h.readStateFile("sessions/test-session/git-actions-journal.jsonl");
  assert.ok(journal?.includes('"reset-soft"') && journal.includes('"checkout"') && journal.includes('"restore-index"'));
  // 轮末工作区是干净的（已提交），没有需要救援的文件
  assert.doesNotMatch(logs(h), /已保存救援副本/);
});

test("默认（不带 --git）在非 TUI 下只恢复文件并提示 git 命令；提交保留", async () => {
  const { core, h } = await setup();
  await h.runTurn("commit", async () => {
    await write(core, "main.c", "committed\n");
    await git(core, "add", "-A");
    await git(core, "commit", "-qm", "work");
  });
  await h.command("undo");
  assert.equal(await read(core, "main.c"), "int app_core;\n");
  assert.equal((await git(core, "log", "--oneline")).split("\n").filter(Boolean).length, 2, "提交保留");
  assert.match(logs(h), /git reset --soft/);
  assert.equal(h.state()!.redo[0].mode, "files+conv");
});

test("轮后有轮外改动（自己 add 的文件）→ 切回分支与恢复暂存区都被拒绝，文件仍恢复", async () => {
  const { core, h } = await setup();
  await h.runTurn("feature work", async () => {
    await git(core, "checkout", "-q", "-b", "feature");
    await write(core, "main.c", "on feature\n");
    await git(core, "add", "-A");
    await git(core, "commit", "-qm", "work");
  });
  await write(core, "util.c", "user\n");
  await git(core, "add", "util.c");
  await h.command("undo", "--git");
  assert.match(logs(h), /跳过「切回原分支」：.*不属于本轮的改动.*git stash/);
  assert.match(logs(h), /跳过「恢复暂存区」：轮次之后暂存区又被改动/);
  assert.equal(await head(core), "feature", "HEAD 未动");
  assert.equal(await read(core, "main.c"), "int app_core;\n");
  assert.equal(await read(core, "util.c"), "user\n", "用户文件不受影响");
  const rescueDir = path.join(h.state()!.storage!.stateDir, "sessions/test-session/rescue");
  const rescues = await fs.readdir(rescueDir);
  assert.equal(rescues.length, 1);
  assert.equal(await fs.readFile(path.join(rescueDir, rescues[0], "app/core/util.c"), "utf8"), "user\n");
});

test("原分支被删 → 以 detached 方式切回并给出警告（TUI 二次确认）", async () => {
  const { root, core, h } = await setup();
  await h.runTurn("feature work", async () => {
    await git(core, "checkout", "-q", "-b", "feature");
    await write(core, "main.c", "on feature\n");
  });
  const master = (await git(core, "rev-parse", "master")).trim();
  await git(core, "branch", "-q", "-D", "master");
  const ui = await asTUI(root, h, ["文件 + 对话 + 回退 git 状态"], [true, true]);
  await ui.command("undo");
  assert.equal(await head(core), "HEAD");
  assert.equal(await sha(core), master);
  assert.equal(await read(core, "main.c"), "int app_core;\n");
  assert.match(logs(ui), /detached/);
});

test("取消确认 → 不执行任何 git 动作；文件仍按所选模式恢复，HEAD 不动", async () => {
  const { root, core, h } = await setup();
  await h.runTurn("feature work", async () => {
    await git(core, "checkout", "-q", "-b", "feature");
    await write(core, "main.c", "on feature\n");
  });
  const ui = await asTUI(root, h, ["文件 + 对话 + 回退 git 状态"], [false]);
  await ui.command("undo");
  assert.equal(await head(core), "feature", "HEAD 不动");
  assert.equal(await read(core, "main.c"), "int app_core;\n", "文件按所选模式恢复");
  assert.doesNotMatch(logs(ui), /切回原分支：已切回/);
});

test("已推送的提交：commitsPushed=true，撤销需二次确认（TUI）", async () => {
  const { root, core, h } = await setup();
  const remote = path.join(root, ".repo", "remote.git");
  await git(root, "init", "-q", "--bare", remote);
  await git(core, "remote", "add", "origin", remote);
  await git(core, "push", "-q", "-u", "origin", "master");
  await h.runTurn("feature work", async () => {
    await write(core, "main.c", "pushed\n");
    await git(core, "add", "-A");
    await git(core, "commit", "-qm", "work");
    await git(core, "push", "-q", "origin", "master");
  });
  const pt = h.state()!.turns[0].projects[0];
  assert.equal(pt.commitsCreated, 1);
  assert.equal(pt.commitsPushed, true);
  const ui = await asTUI(root, h, ["文件 + 对话 + 回退 git 状态"], [true, true]);
  await ui.command("undo");
  assert.equal(ui.confirms.length, 0, "两次确认都被消费");
  assert.match(logs(ui), /撤销提交：已撤销/);
});
