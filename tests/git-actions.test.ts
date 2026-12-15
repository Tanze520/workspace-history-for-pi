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

async function commitOnFeature(core: string, h: H, changeMore?: () => Promise<void>): Promise<string> {
  await h.runTurn("branch and commit", async () => {
    await git(core, "checkout", "-qb", "feature/x");
    await changeMore?.();
    await commitChange(core);
  });
  return sha(core);
}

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

test("只切换到已有 feature：确认 /undo --git 后恢复 main 的修改、新建和删除，清除两类事务记录", async (t) => {
  const { core, h } = await setup(t);
  await git(core, "branch", "-m", "main");
  await write(core, "removed.txt", "on main\n");
  await git(core, "add", "removed.txt");
  await git(core, "commit", "-qm", "baseline A");
  const a = await sha(core), index = await git(core, "ls-files", "-s", "-z");
  await git(core, "checkout", "-qb", "feature");
  await fs.unlink(path.join(core, "removed.txt"));
  await commitChange(core);
  const b = await sha(core);
  await git(core, "checkout", "-q", "main");

  await h.runTurn("checkout feature", async () => { await git(core, "checkout", "-q", "feature"); });
  const [project] = h.state()!.turns[0].projects;
  assert.equal(project.commitsCreated, 0);
  assert.deepEqual(project.files.map(f => f.path).sort(), ["added.txt", "main.c", "removed.txt"]);
  const confirm = t.mock.method(h.ctx.ui, "confirm", async () => true);
  await h.command("undo", "--git");

  assert.ok(confirm.mock.callCount() > 0, logs(h));
  assert.equal(await head(core), "main", logs(h));
  assert.equal(await sha(core), a);
  assert.equal(await sha(core, "refs/heads/feature"), b);
  assert.equal(await git(core, "ls-files", "-s", "-z"), index);
  assert.equal(await git(core, "status", "--porcelain"), "");
  assert.equal(await read(core, "main.c"), "int app_core;\n");
  assert.equal(await read(core, "removed.txt"), "on main\n");
  await assert.rejects(read(core, "added.txt"), { code: "ENOENT" });
  assert.equal(await h.state()!.store!.readJournal(), null, logs(h));
  assert.equal(await h.readStateFile("git-intent.json"), null, logs(h));
  assert.equal(h.editorText, "checkout feature");
  assert.equal(h.state()!.redo.length, 0, "do not replay feature's files on main");
});

test("五文件示例：回到 main 的 A，保留 feature/x 的 B；不重放文件、索引或 redo", async (t) => {
  const { root, core, h } = await setup(t);
  await git(core, "branch", "-m", "main");
  for (const rel of ["one.txt", "two.txt", "removed.txt"]) await write(core, rel, `base ${rel}\n`);
  await git(core, "add", "-A");
  await git(core, "commit", "-qm", "baseline A");
  const a = await sha(core), index = await git(core, "ls-files", "-s", "-z");
  const b = await commitOnFeature(core, h, async () => {
    await write(core, "one.txt", "feature one\n");
    await write(core, "two.txt", "feature two\n");
    await fs.unlink(path.join(core, "removed.txt"));
  });
  const turn = h.state()!.turns[0];
  assert.deepEqual(turn.projects.flatMap(p => p.files.map(f => f.path)).sort(), ["added.txt", "main.c", "one.txt", "removed.txt", "two.txt"]);
  assert.equal(turn.projects[0].headBefore.sha, a);
  assert.deepEqual(turn.projects[0].createdCommitShas, [b]);
  assert.equal(turn.projects[0].stagingChanged, true);

  // A stale redo entry must not survive the branch change.
  const oldRedo = [{ turnId: "earlier-turn", mode: "files" as const, originLeaf: null }];
  h.state()!.redo.push(...oldRedo);
  h.pi.appendEntry("wsfp:redo", oldRedo);
  await write(path.join(root, "app/tools"), "main.c", "independent edit\n");
  const confirmations: string[] = [];
  h.ctx.ui.confirm = async (_title, message) => { confirmations.push(message); return true; };
  const fileReplay = t.mock.method(h.state()!.store!, "beginJournal", async () => assert.fail("checkout must not be followed by a file restore"));
  await h.command("undo");

  assert.equal(confirmations.length, 1, logs(h));
  for (const part of ["main", a.slice(0, 12), "feature/x", b.slice(0, 12), "/redo"]) assert.ok(confirmations[0].includes(part));
  assert.equal(await head(core), "main", logs(h));
  assert.equal(await sha(core), a);
  assert.equal(await sha(core, "refs/heads/feature/x"), b);
  assert.equal(await git(core, "show", "feature/x:main.c"), "committed\n");
  assert.equal(await git(core, "ls-files", "-s", "-z"), index);
  assert.equal(await git(core, "status", "--porcelain"), "");
  assert.equal(await read(core, "main.c"), "int app_core;\n");
  for (const rel of ["one.txt", "two.txt", "removed.txt"]) assert.equal(await read(core, rel), `base ${rel}\n`);
  await assert.rejects(read(core, "added.txt"), { code: "ENOENT" });
  assert.equal(await read(path.join(root, "app/tools"), "main.c"), "independent edit\n");
  assert.deepEqual(h.branch(h.leafId).map(e => e.customType), ["wsfp:redo"]);
  assert.equal(h.editorText, "branch and commit");
  assert.equal(h.state()!.redo.length, 0);
  assert.deepEqual(h.anchors.at(-1), { type: "wsfp:redo", data: [] });
  assert.equal(await h.readStateFile("git-intent.json"), null);
  const audit = await h.readStateFile("sessions/test-session/git-actions-journal.jsonl");
  assert.deepEqual(audit?.trim().split("\n").map(line => JSON.parse(line).kind), ["checkout"]);

  await h.command("redo");
  assert.equal(await head(core), "main");
  assert.equal(await sha(core, "refs/heads/feature/x"), b);
  assert.equal(await git(core, "ls-files", "-s", "-z"), index);
  assert.equal(await git(core, "status", "--porcelain"), "");
  assert.equal(fileReplay.mock.callCount(), 0);
});

test("原分支已从 A 前进到 C：保留 feature/x、原分支新提交和对话", async (t) => {
  const { core, h } = await setup(t);
  await git(core, "branch", "-m", "main");
  const a = await sha(core);
  const b = await commitOnFeature(core, h);
  const c = (await git(core, "commit-tree", `${a}^{tree}`, "-p", a, "-m", "main moved independently")).trim();
  await git(core, "branch", "-f", "main", c);
  const leaf = h.leafId;
  await h.command("undo");
  assert.equal(await sha(core, "refs/heads/main"), c);
  assert.equal(await head(core), "feature/x");
  assert.equal(await sha(core), b);
  assert.equal(h.leafId, leaf);
  assert.equal(await read(core, "main.c"), "committed\n");
  assert.equal(await h.readStateFile("git-intent.json"), null);
  assert.match(logs(h), /原分支的 tip 已变化/);
});

test("第 4 项在确认后重查现场；取消或出现新编辑、暂存、分支推进都不切换", async (t) => {
  for (const change of ["decline", "file", "stage", "new-tip"] as const) {
    await t.test(change, async (sub) => {
      const { core, h } = await setup(sub);
      const orig = await head(core), a = await sha(core);
      await commitOnFeature(core, h);
      let confirmed = 0;
      h.ctx.ui.confirm = async () => {
        confirmed++;
        if (change === "new-tip") await git(core, "commit", "--allow-empty", "-qm", "newer feature tip");
        if (change === "file" || change === "stage") {
          await write(core, "main.c", "edited in confirmation\n");
          if (change === "stage") await git(core, "add", "main.c");
        }
        return change !== "decline";
      };
      const leaf = h.leafId, oldIndex = await git(core, "ls-files", "-s", "-z");
      await h.command("undo");
      assert.equal(confirmed, 1, logs(h));
      assert.equal(await head(core), "feature/x");
      assert.equal(await sha(core, `refs/heads/${orig}`), a);
      assert.equal(h.leafId, leaf);
      assert.equal(await h.readStateFile("git-intent.json"), null);
      assert.equal(h.state()!.redo.length, 0);
      assert.equal(await read(core, "main.c"), change === "file" || change === "stage" ? "edited in confirmation\n" : "committed\n");
      if (change === "stage") assert.equal(await git(core, "show", ":main.c"), "edited in confirmation\n");
      else assert.equal(await git(core, "ls-files", "-s", "-z"), oldIndex);
      if (change === "new-tip") assert.equal((await git(core, "log", "-1", "--format=%s")).trim(), "newer feature tip");
    });
  }
});

test("对话导航取消时不执行 Git；已导航但 checkout 失败时报告部分完成并保留意图", async (t) => {
  for (const failure of ["navigation", "checkout"] as const) {
    await t.test(failure, async (sub) => {
      const { core, h } = await setup(sub);
      const b = await commitOnFeature(core, h), leaf = h.leafId;
      if (failure === "navigation") h.ctx.navigateTree = async () => ({ cancelled: true });
      else {
        const runner = h.state()!.git!;
        const checked = runner.checked.bind(runner);
        sub.mock.method(runner, "checked", async (...args: Parameters<typeof checked>) => {
          if (args[1][0] === "checkout") throw new Error("injected checkout failure");
          return checked(...args);
        });
      }

      await h.command("undo");
      assert.equal(await head(core), "feature/x");
      assert.equal(await sha(core), b);
      assert.equal(await read(core, "main.c"), "committed\n");
      assert.equal(h.state()!.redo.length, 0);
      const intent = await h.readStateFile("git-intent.json");
      if (failure === "navigation") {
        assert.equal(h.leafId, leaf);
        assert.equal(intent, null);
        assert.match(logs(h), /导航取消/);
      } else {
        assert.equal(h.leafId, null);
        assert.ok(intent && JSON.parse(intent).intents[0].kind === "checkout");
        assert.match(logs(h), /injected checkout failure/);
        assert.match(logs(h), /对话已移动/);
      }
    });
  }
});

test("切分支提交同时改了另一个子仓时，不执行单仓快捷路径", async (t) => {
  const { root, core, h } = await setup(t);
  const other = path.join(root, "app/tools"), a = await sha(core), orig = await head(core);
  const b = await commitOnFeature(core, h, () => write(other, "main.c", "changed in the same turn\n"));
  assert.equal(h.state()!.turns[0].projects.length, 2);
  const leaf = h.leafId;
  await h.command("undo");
  assert.equal(await head(core), "feature/x");
  assert.equal(await sha(core), b);
  assert.equal(await sha(core, `refs/heads/${orig}`), a);
  assert.equal(await read(other, "main.c"), "changed in the same turn\n");
  assert.equal(h.leafId, leaf);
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
