import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { git, makeRepoWorkspace, write } from "./helpers/fixture.ts";
import { Harness, createHarness, type Harness as H } from "./helpers/harness.ts";

const settings = { gitActions: true, treeRestore: true };
const choose = "文件 + 对话 + 回退 git 状态";
async function setup(t: TestContext, hasUI = true) {
  const ws = await makeRepoWorkspace(["app/core", "app/tools"]);
  const core = path.join(ws.root, "app/core");
  const h = await createHarness({ cwd: ws.root, settings, hasUI, choices: [choose], confirms: [true, true, true] });
  t.after(() => fs.rm(ws.root, { recursive: true, force: true }));
  assert.ok(h.state()!.ready, h.state()!.reason);
  return { root: ws.root, core, h };
}

const head = (core: string) => git(core, "rev-parse", "--abbrev-ref", "HEAD").then((s) => s.trim());
const sha = (core: string, ref = "HEAD") => git(core, "rev-parse", ref).then((s) => s.trim());
const read = (core: string, rel: string) => fs.readFile(path.join(core, rel), "utf8");
const logs = (h: H) => h.log.map((l) => l.message).join("\n");
const commitChange = async (core: string) => {
  await write(core, "main.c", "committed\n"); await write(core, "added.txt", "new\n");
  await git(core, "add", "-A"); await git(core, "commit", "-qm", "work");
};

test("同一分支的明确确认：reset 之后仍只接受已证实的中间态，并核验恢复的索引", async (t) => {
  const { core, h } = await setup(t);
  const base = await sha(core), beforeIndex = await git(core, "ls-files", "-s", "-z");
  await h.runTurn("commit", () => commitChange(core));
  await h.command("undo");
  assert.equal(await sha(core), base, logs(h));
  assert.equal(await head(core), "master");
  assert.equal(await git(core, "ls-files", "-s", "-z"), beforeIndex, logs(h));
  assert.equal(await read(core, "main.c"), "int app_core;\n"); await assert.rejects(fs.access(path.join(core, "added.txt")));
  assert.equal(h.state()!.redo.length, 1, logs(h));
  const audit = await h.readStateFile("sessions/test-session/git-actions-journal.jsonl");
  assert.ok(audit?.includes('"reset-soft"') && audit.includes('"restore-index"'));
  assert.equal(await h.readStateFile("git-intent.json"), null);
});

test("切分支并提交不再尝试 reset 后强制 checkout：在第一项写入前整体拒绝", async (t) => {
  const { core, h } = await setup(t);
  await h.runTurn("branch and commit", async () => { await git(core, "checkout", "-qb", "feature"); await commitChange(core); });
  const tip = await sha(core), index = await git(core, "ls-files", "-s", "-z");
  await h.command("undo");
  assert.equal(await head(core), "feature"); assert.equal(await sha(core), tip); assert.equal(await read(core, "main.c"), "committed\n");
  assert.equal(await git(core, "ls-files", "-s", "-z"), index); assert.equal(h.state()!.redo.length, 0);
  assert.equal(await h.readStateFile("git-intent.json"), null);
});

test("非交互 --git 不写；默认 undo 只恢复文件，不回退提交或对话", async (t) => {
  const { core, h } = await setup(t, false);
  await h.runTurn("commit", () => commitChange(core));
  const tip = await sha(core);
  await h.command("undo", "--with-conversation --git");
  assert.equal(await sha(core), tip); assert.equal(await read(core, "main.c"), "committed\n"); assert.equal(h.state()!.redo.length, 0);
  await h.command("undo");
  assert.equal(await sha(core), tip); assert.equal(await read(core, "main.c"), "int app_core;\n");
  assert.equal(h.state()!.redo[0].mode, "files");
});

test("轮后用户暂存，即使路径原本属于本轮，也不能覆盖其内容或索引", async (t) => {
  const { core, h } = await setup(t);
  await h.runTurn("commit", () => commitChange(core));
  const tip = await sha(core);
  await write(core, "main.c", "user\n"); await git(core, "add", "main.c");
  const index = await git(core, "ls-files", "-s", "-z");
  await h.command("undo");
  assert.equal(await sha(core), tip); assert.equal(await read(core, "main.c"), "user\n");
  assert.equal(await git(core, "ls-files", "-s", "-z"), index); assert.equal(h.state()!.redo.length, 0);
});

test("原分支被删：不将 detached 当成新的已确认目标", async (t) => {
  const { core, h } = await setup(t);
  await h.runTurn("switch", async () => { await git(core, "checkout", "-qb", "feature"); });
  await git(core, "branch", "-d", "master"); await h.command("undo");
  assert.equal(await head(core), "feature"); assert.equal(h.state()!.redo.length, 0);
});

test("重启后 TUI 取消确认，文件、HEAD 和 redo 不变", async (t) => {
  const { root, core, h } = await setup(t);
  await h.runTurn("switch", async () => { await git(core, "checkout", "-qb", "feature"); });
  await h.fire("session_shutdown", {});
  const ui = new Harness({ cwd: root, hasUI: true, settings, choices: [choose], confirms: [false] });
  ui.entries.push(...h.entries); ui.leafId = h.leafId; await ui.start();
  await ui.command("undo");
  assert.equal(await head(core), "feature"); assert.equal(ui.state()!.redo.length, 0);
  assert.equal(await ui.readStateFile("git-intent.json"), null);
});

test("提交已推送到临时本地 bare 仓时，需二次确认才能撤销", async (t) => {
  const { root, core, h } = await setup(t);
  const remote = path.join(root, ".repo", "remote.git");
  await git(root, "init", "-q", "--bare", remote); await git(core, "remote", "add", "origin", remote);
  await git(core, "push", "-q", "-u", "origin", "master");
  const base = await sha(core);
  await h.runTurn("pushed commit", async () => { await commitChange(core); await git(core, "push", "-q", "origin", "master"); });
  assert.equal(h.state()!.turns[0].projects[0].commitsPushed, true);
  // Do not depend on the harness default confirm=true: explicitly reject the second confirmation.
  h.confirms = [true, false]; const tip = await sha(core); await h.command("undo");
  assert.equal(await sha(core), tip); assert.deepEqual(h.confirms, []);
  h.choices.push(choose); h.confirms = [true, true, true]; await h.command("undo");
  assert.equal(await sha(core), base, logs(h));
});
