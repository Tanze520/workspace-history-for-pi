import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { git, makeRepoWorkspace, write } from "./helpers/fixture.ts";
import { createHarness, type Harness } from "./helpers/harness.ts";
import { applySteps, buildPlan, checkSteps, recoverJournal, stepsForTurn } from "../src/restore.ts";
import type { Store } from "../src/store.ts";
import type { Scope } from "../src/types.ts";

async function setup(): Promise<{ root: string; core: string; h: Harness; store: Store; scope: Scope }> {
  const ws = await makeRepoWorkspace(["app/core", "app/tools"]);
  const core = path.join(ws.root, "app/core");
  await write(core, "util.h", "h\n");
  await git(core, "add", "-A");
  await git(core, "commit", "-qm", "add util");
  const h = await createHarness({ cwd: ws.root });
  const st = h.state()!;
  return { root: ws.root, core, h, store: st.store!, scope: st.scope! };
}

test("撤销后文件回到轮前内容，重做后再回去；新建/删除也可逆", async () => {
  const { core, h, store, scope } = await setup();
  await h.runTurn("edit", async () => {
    await write(core, "main.c", "changed\n");
    await write(core, "new.txt", "n\n");
    await fs.rm(path.join(core, "util.h"));
  });
  const turn = h.state()!.turns[0];
  const undo = stepsForTurn(turn, "undo", scope);
  assert.deepEqual(await checkSteps(undo, scope), []);
  const s1 = await applySteps(undo, scope, store);
  assert.equal(s1.restored + s1.created + s1.deleted, 3);
  assert.equal(await fs.readFile(path.join(core, "main.c"), "utf8"), "int app_core;\n");
  assert.equal(await fs.readFile(path.join(core, "util.h"), "utf8"), "h\n");
  await assert.rejects(fs.access(path.join(core, "new.txt")));
  assert.equal(await store.readJournal(), null, "完成后 journal 清除");
  const redo = stepsForTurn(turn, "redo", scope);
  assert.deepEqual(await checkSteps(redo, scope), []);
  await applySteps(redo, scope, store);
  assert.equal(await fs.readFile(path.join(core, "main.c"), "utf8"), "changed\n");
  assert.equal(await fs.readFile(path.join(core, "new.txt"), "utf8"), "n\n");
  await assert.rejects(fs.access(path.join(core, "util.h")));
});

test("脏检查：轮次之后被改动的文件导致拒绝，文件保持不动", async () => {
  const { core, h, scope } = await setup();
  await h.runTurn("edit", () => write(core, "main.c", "changed\n"));
  await write(core, "main.c", "user edit\n");
  const undo = stepsForTurn(h.state()!.turns[0], "undo", scope);
  const conflicts = await checkSteps(undo, scope);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].path, "main.c");
  assert.equal(await fs.readFile(path.join(core, "main.c"), "utf8"), "user edit\n");
});

test("两轮同文件：buildPlan 反向链式撤销", async () => {
  const { core, h, store, scope } = await setup();
  await h.runTurn("one", () => write(core, "main.c", "v1\n"));
  await h.runTurn("two", () => write(core, "main.c", "v2\n"));
  const [t1] = h.state()!.turns;
  const leaf = h.ctx.sessionManager.getLeafId();
  const plan = buildPlan(h.state()!.turns, new Set(h.branch(leaf!).map((e) => e.id)), new Set(h.branch(t1.beforeLeafId).map((e) => e.id)), scope);
  assert.deepEqual(plan.map((s) => [s.kind, s.seq]), [["undo", 2], ["undo", 1]]);
  assert.deepEqual(await checkSteps(plan, scope), []);
  await applySteps(plan, scope, store);
  assert.equal(await fs.readFile(path.join(core, "main.c"), "utf8"), "int app_core;\n");
});

test("journal 续做：中断后重启可幂等完成", async () => {
  const { core, h, store, scope } = await setup();
  const content = Buffer.from("from journal\n");
  const ref = await store.putBlob(content);
  // A pre-upgrade v2 journal really has no txId; recovery must not clear and re-begin it.
  await fs.writeFile(store.journalPath, JSON.stringify({ version: 2, ops: [{ project: "app/core", path: "jr.txt", abs: "", write: ref, type: "file", mode: 0o644, expected: null }], done: 0 }), { mode: 0o600 });
  const summary = await recoverJournal(store, scope);
  assert.equal(summary?.created, 1);
  assert.equal(await fs.readFile(path.join(core, "jr.txt"), "utf8"), "from journal\n");
  assert.equal(await store.readJournal(), null);
});

test("applySteps 拒绝写入 .git 路径（预检失败且不写）", async () => {
  const { core, h, store, scope } = await setup();
  await write(core, "out/.git-lookalike", "x");
  const turn = {
    id: "fake",
    seq: 1,
    sessionId: "s",
    prompt: "",
    userEntryId: "u",
    beforeLeafId: "",
    finalLeafId: "",
    startedAt: "",
    settledAt: "",
    projects: [
      {
        project: "app/core",
        headBefore: { ref: "master", sha: null },
        headAfter: { ref: "master", sha: null },
        headMoved: false,
        commitsCreated: 0,
        commitsPushed: false,
        mergesInRange: 0,
        stagingChanged: false,
        indexBefore: null,
        indexBeforeFp: "",
        indexAfterFp: "",
        inProgressAfter: [],
        stashChanged: false,
        d0Paths: [],
        files: [
          {
            path: ".git/config",
            before: null,
            after: await store.putBlob(Buffer.from("fixture")),
            beforeSource: "absent" as const,
            beforeType: "file" as const,
            afterType: "file" as const,
            binary: false,
          },
        ],
        unavailablePaths: [],
      },
    ],
  };
  assert.throws(() => stepsForTurn(turn, "undo", scope), /路径不安全/);
  assert.equal(await store.readJournal(), null);
  assert.equal(await git(core, "rev-parse", "--is-inside-work-tree"), "true\n", "仓库元数据未被触碰");
});
