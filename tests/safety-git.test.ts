import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { git, makePlainGit, makeRepoWorkspace, write } from "./helpers/fixture.ts";
import { createHarness } from "./helpers/harness.ts";
import { planRestoreIndex } from "../src/git-actions.ts";

const interactive = { hasUI: true, settings: { gitActions: true, treeRestore: true }, choices: ["文件 + 对话 + 回退 git 状态"], confirms: [true, true, true] };
const head = (root: string) => git(root, "rev-parse", "--abbrev-ref", "HEAD").then((s) => s.trim());
const sha = (root: string, ref = "HEAD") => git(root, "rev-parse", ref).then((s) => s.trim());

test("已有领先分支只切换未提交：commitsCreated=0，undo 不 reset 既有 tip", async () => {
  const ws = await makeRepoWorkspace(["app/core"]);
  try {
    const core = path.join(ws.root, "app/core");
    await git(core, "checkout", "-q", "-b", "feature");
    await write(core, "feature.txt", "existing\n");
    await git(core, "add", "feature.txt");
    await git(core, "commit", "-qm", "existing feature");
    const existingTip = await sha(core, "feature");
    await git(core, "checkout", "-q", "master");
    const h = await createHarness({ cwd: ws.root, ...interactive });
    await h.runTurn("switch only", async () => { await git(core, "checkout", "-q", "feature"); });
    const pt = h.state()!.turns[0].projects[0];
    assert.equal(pt.commitsCreated, 0);
    assert.deepEqual(pt.createdCommitShas, []);
    await h.command("undo");
    assert.equal(await sha(core, "feature"), existingTip);
    assert.equal(await head(core), "master", h.log.map((x) => x.message).join("\n"));
  } finally {
    await fs.rm(ws.root, { recursive: true, force: true });
  }
});

test("原分支 tip 轮外移动：在任何 reset/checkout 前拒绝", async () => {
  const ws = await makeRepoWorkspace(["app/core"]);
  try {
    const core = path.join(ws.root, "app/core");
    await git(core, "branch", "feature");
    const base = await sha(core);
    const h = await createHarness({ cwd: ws.root, ...interactive });
    await h.runTurn("switch", async () => { await git(core, "checkout", "-q", "feature"); });
    const tree = (await git(core, "rev-parse", "HEAD^{tree}")).trim();
    const moved = (await git(core, "commit-tree", tree, "-p", base, "-m", "move master")).trim();
    await git(core, "branch", "-f", "master", moved);
    await h.command("undo");
    assert.equal(await head(core), "feature");
    assert.equal(await sha(core), base);
    assert.equal(h.state()!.redo.length, 0);
    assert.match(h.log.map((x) => x.message).join("\n"), /原分支的 tip 已变化/);
  } finally {
    await fs.rm(ws.root, { recursive: true, force: true });
  }
});

test("有轮前脏文件且切分支/提交：不以救援清单授权强制 checkout", async () => {
  const { root } = await makePlainGit();
  try {
    await write(root, "b.txt", "base b\n");
    await git(root, "add", "b.txt");
    await git(root, "commit", "-qm", "add b");
    await write(root, "a.c", "user pre-turn dirty\n");
    const beforeIndex = await git(root, "ls-files", "-s", "-z");
    const h = await createHarness({ cwd: root, ...interactive });
    await h.runTurn("branch and commit b", async () => {
      await git(root, "checkout", "-q", "-b", "feature");
      await write(root, "b.txt", "agent b\n");
      await git(root, "add", "b.txt");
      await git(root, "commit", "-qm", "agent b");
    });
    assert.deepEqual(h.state()!.turns[0].projects[0].preTurnDirtyFiles?.map((f) => f.path), ["a.c"]);
    const index = await git(root, "ls-files", "-s", "-z");
    await h.command("undo");
    assert.equal(await fs.readFile(path.join(root, "a.c"), "utf8"), "user pre-turn dirty\n");
    assert.equal(await fs.readFile(path.join(root, "b.txt"), "utf8"), "agent b\n");
    assert.equal(await head(root), "feature");
    assert.equal(await git(root, "ls-files", "-s", "-z"), index);
    assert.notEqual(index, beforeIndex); assert.equal(h.state()!.redo.length, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("轮前 chmod +x 的保护文件：不自动切分支或覆盖权限", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX executable bit");
  const { root } = await makePlainGit();
  try {
    await fs.chmod(path.join(root, "a.c"), 0o755);
    const h = await createHarness({ cwd: root, ...interactive });
    await h.runTurn("branch only", async () => { await git(root, "checkout", "-q", "-b", "feature"); });
    assert.deepEqual(h.state()!.turns[0].projects[0].preTurnDirtyFiles?.map((f) => f.path), ["a.c"]);
    await h.command("undo");
    assert.equal(await head(root), "feature"); assert.equal(h.state()!.redo.length, 0);
    const stat = await fs.stat(path.join(root, "a.c"));
    assert.equal(stat.mode & 0o111, 0o111);
    assert.equal(await fs.readFile(path.join(root, "a.c"), "utf8"), "int a;\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("轮后用户修改保护集文件：在 Git 写入前拒绝而不是强制恢复旧快照", async () => {
  const { root } = await makePlainGit();
  try {
    await write(root, "a.c", "user pre-turn\n");
    const h = await createHarness({ cwd: root, ...interactive });
    await h.runTurn("branch", async () => { await git(root, "checkout", "-q", "-b", "feature"); });
    const featureTip = await sha(root);
    await write(root, "a.c", "user post-turn\n");
    await h.command("undo");
    assert.equal(await fs.readFile(path.join(root, "a.c"), "utf8"), "user post-turn\n");
    assert.equal(await head(root), "feature");
    assert.equal(await sha(root), featureTip);
    assert.equal(h.state()!.redo.length, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("轮前暂存删除 + 切分支提交：文件和索引维持当前状态，不声称重放成功", async () => {
  const { root } = await makePlainGit();
  try {
    await write(root, "b.txt", "base b\n");
    await git(root, "add", "b.txt");
    await git(root, "commit", "-qm", "add b");
    await git(root, "rm", "-q", "a.c");
    const beforeIndex = await git(root, "ls-files", "-s", "-z");
    const h = await createHarness({ cwd: root, ...interactive });
    await h.runTurn("branch and commit b", async () => {
      await git(root, "checkout", "-q", "-b", "feature");
      await write(root, "b.txt", "agent b\n");
      await git(root, "add", "b.txt");
      await git(root, "commit", "-qm", "agent b");
    });
    assert.deepEqual(h.state()!.turns[0].projects[0].preTurnDirtyFiles?.map((f) => f.path), ["a.c"]);
    const index = await git(root, "ls-files", "-s", "-z");
    await h.command("undo");
    await assert.rejects(fs.access(path.join(root, "a.c")));
    assert.equal(await fs.readFile(path.join(root, "b.txt"), "utf8"), "agent b\n");
    assert.equal(await head(root), "feature");
    assert.equal(await git(root, "ls-files", "-s", "-z"), index);
    assert.notEqual(index, beforeIndex); assert.equal(h.state()!.redo.length, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("restore-index 在 plan 后发生用户暂存：执行时拒绝且保留用户索引", async () => {
  const { root } = await makePlainGit();
  try {
    const h = await createHarness({ cwd: root });
    await h.runTurn("agent commit", async () => {
      await write(root, "a.c", "agent\n");
      await git(root, "add", "a.c");
      await git(root, "commit", "-qm", "agent");
    });
    const st = h.state()!;
    const plan = await planRestoreIndex({ git: st.git!, store: st.store! }, st.scope!.projects[0], st.turns[0].projects[0]);
    assert.equal(plan.ok, true);
    await write(root, "a.c", "user staged\n");
    await git(root, "add", "a.c");
    const result = await plan.run();
    assert.equal(result.status, "refused");
    assert.equal((await git(root, "diff", "--cached", "--name-only")).trim(), "a.c");
    assert.equal(await git(root, "show", ":a.c"), "user staged\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("确认期间用户重新暂存：控制器在首个 Git 写动作前中止", async () => {
  const { root } = await makePlainGit();
  try {
    const h = await createHarness({ cwd: root, ...interactive });
    await h.runTurn("agent commit", async () => {
      await write(root, "a.c", "agent\n");
      await git(root, "add", "a.c");
      await git(root, "commit", "-qm", "agent");
    });
    const committedTip = await sha(root);
    h.choices.push("文件 + 对话 + 回退 git 状态");
    h.ctx.ui.confirm = async () => {
      await write(root, "a.c", "user staged during confirm\n");
      await git(root, "add", "a.c");
      return true;
    };
    await h.command("undo");
    assert.equal(await sha(root), committedTip);
    assert.equal(await git(root, "show", ":a.c"), "user staged during confirm\n");
    assert.equal(h.state()!.redo.length, 0);
    assert.match(h.log.map((x) => x.message).join("\n"), /暂存区|工作区/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("unborn 首次提交记录 root diff 和实际新提交，但不执行无安全目标的 reset", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wsfp-unborn-safe-"));
  try {
    await git(root, "init", "-q");
    const h = await createHarness({ cwd: root });
    await h.runTurn("first commit", async () => {
      await write(root, "first.txt", "first\n");
      await git(root, "add", "-A");
      await git(root, "commit", "-qm", "first");
    });
    const pt = h.state()!.turns[0].projects[0];
    assert.equal(pt.commitsCreated, 1);
    assert.equal(pt.createdCommitShas?.length, 1);
    assert.equal(pt.resetTarget, null);
    assert.deepEqual(pt.files.map((f) => f.path), ["first.txt"]);
    await h.command("undo", "--files-only");
    await assert.rejects(fs.access(path.join(root, "first.txt")));
    assert.equal((await git(root, "log", "--oneline")).trim().split("\n").length, 1, "文件撤销不删除首次提交");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("SHA-256 仓库完整 Git undo 使用 64 位 null OID", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wsfp-sha256-safe-"));
  try {
    await git(root, "init", "-q", "--object-format=sha256");
    await write(root, "a.txt", "base\n");
    await git(root, "add", "a.txt");
    await git(root, "commit", "-qm", "init");
    const beforeIndex = await git(root, "ls-files", "-s", "-z");
    const base = await sha(root);
    const h = await createHarness({ cwd: root, ...interactive });
    await h.runTurn("commit", async () => {
      await write(root, "a.txt", "changed\n");
      await write(root, "b.txt", "new\n");
      await git(root, "add", "-A");
      await git(root, "commit", "-qm", "work");
    });
    await h.command("undo");
    assert.equal(await sha(root), base);
    assert.equal(await git(root, "ls-files", "-s", "-z"), beforeIndex);
    assert.equal(await fs.readFile(path.join(root, "a.txt"), "utf8"), "base\n");
    await assert.rejects(fs.access(path.join(root, "b.txt")));
    assert.doesNotMatch(h.log.map((x) => x.message).join("\n"), /malformed index info|update-index 失败/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
