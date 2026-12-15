import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { git, makeRepoWorkspace, write } from "./helpers/fixture.ts";
import { createHarness, type Harness } from "./helpers/harness.ts";
import type { Store } from "../src/store.ts";
import type { ProjectTurn, Scope, TurnRecord } from "../src/types.ts";

async function setup(): Promise<{ ws: { root: string }; core: string; tools: string; h: Harness; store: Store; scope: Scope }> {
  const ws = await makeRepoWorkspace(["app/core", "app/tools"]);
  const core = path.join(ws.root, "app/core");
  await write(core, "util.h", "h\n");
  await git(core, "add", "-A");
  await git(core, "commit", "-qm", "add util");
  const h = await createHarness({ cwd: ws.root });
  const st = h.state()!;
  assert.ok(st.ready, st.reason);
  return { ws, core, tools: path.join(ws.root, "app/tools"), h, store: st.store!, scope: st.scope! };
}

function pt(turn: TurnRecord, rel: string): ProjectTurn {
  const p = turn.projects.find((x) => x.project === rel);
  assert.ok(p, `project ${rel} in turn`);
  return p;
}

async function blob(store: Store, ref: { sha256: string; size: number } | null): Promise<string | null> {
  return ref ? (await store.getBlob(ref)).toString("utf8") : null;
}

test("记录：修改/新建/删除被记录，忽略文件不记录，before 来自索引快照", async () => {
  const { core, h, store } = await setup();
  await h.runTurn("edit", async () => {
    await write(core, "main.c", "changed\n");
    await write(core, "new.txt", "n\n");
    await fs.rm(path.join(core, "util.h"));
    await write(core, "out/x.o", "binary-ish");
  });
  const turns = h.state()!.turns;
  assert.equal(turns.length, 1);
  const p = pt(turns[0], "app/core");
  assert.equal(turns[0].projects.length, 1, "只记录有变化的项目");
  const files = Object.fromEntries(p.files.map((f) => [f.path, f]));
  assert.deepEqual(Object.keys(files).sort(), ["main.c", "new.txt", "util.h"]);
  assert.equal(files["main.c"].beforeSource, "index");
  assert.equal(await blob(store, files["main.c"].before), "int app_core;\n");
  assert.equal(await blob(store, files["main.c"].after), "changed\n");
  assert.equal(files["new.txt"].before, null);
  assert.equal(files["new.txt"].beforeSource, "absent");
  assert.equal(files["util.h"].after, null);
  assert.equal(files["util.h"].afterType, "file");
  assert.equal(p.headMoved, false);
  assert.equal(p.stagingChanged, false);
  assert.equal(turns[0].prompt, "edit");
  assert.ok(turns[0].userEntryId && turns[0].finalLeafId);
  assert.equal(turns[0].beforeLeafId, "", "首个真实 user entry 的 parent 是 null 根");
  assert.equal(turns[0].anchorVersion, 2);
  assert.equal(h.anchors.filter((a) => a.type === "wsfp:turn").length, 1);
  await fs.rm(path.dirname(core), { recursive: true, force: true });
});

test("无变化的轮次只保存对话边界，不写文件历史", async () => {
  const { h } = await setup();
  await h.runTurn("noop");
  assert.equal(h.state()!.turns.length, 0);
  assert.deepEqual(h.anchors.map((a) => a.type), ["wsfp:coverage"]);
  assert.partialDeepStrictEqual(h.anchors[0].data, { status: "empty", conversation: true });
});

test("同一文件连续两轮：第二轮的 before 等于第一轮的 after", async () => {
  const { core, h } = await setup();
  await h.runTurn("one", () => write(core, "main.c", "v1\n"));
  await h.runTurn("two", () => write(core, "main.c", "v2\n"));
  const [t1, t2] = h.state()!.turns;
  assert.equal(pt(t2, "app/core").files[0].beforeSource, "snapshot");
  assert.equal(pt(t2, "app/core").files[0].before!.sha256, pt(t1, "app/core").files[0].after!.sha256);
});

test("轮内切分支再编辑：headMoved=true，before 取自 headBefore:path", async () => {
  const { core, h, store } = await setup();
  await h.runTurn("branch", async () => {
    await git(core, "checkout", "-q", "-b", "feature");
    await write(core, "main.c", "on feature\n");
  });
  const p = pt(h.state()!.turns[0], "app/core");
  assert.equal(p.headMoved, true);
  assert.equal(p.headBefore.ref, "master");
  assert.equal(p.headAfter.ref, "feature");
  assert.equal(p.commitsCreated, 0);
  const f = p.files.find((x) => x.path === "main.c")!;
  assert.equal(f.beforeSource, "headBefore");
  assert.equal(await blob(store, f.before), "int app_core;\n");
});

test("轮内提交：commitsCreated / commitsPushed / stagingChanged 标志", async () => {
  const { core, h } = await setup();
  await h.runTurn("commit", async () => {
    await write(core, "main.c", "committed\n");
    await git(core, "add", "-A");
    await git(core, "commit", "-qm", "work");
  });
  const p = pt(h.state()!.turns[0], "app/core");
  assert.equal(p.commitsCreated, 1);
  assert.equal(p.commitsPushed, false);
  assert.equal(p.stagingChanged, true);
  assert.ok(p.indexBefore, "暂存区变化时保存索引快照");
  assert.equal(p.files.find((x) => x.path === "main.c")!.beforeSource, "headBefore", "轮内 HEAD 移动后，干净文件的 before 取自 headBefore:path");
});

test("权限位变化被记录", async () => {
  const { core, h } = await setup();
  await h.runTurn("chmod", () => fs.chmod(path.join(core, "main.c"), 0o755));
  const p = pt(h.state()!.turns[0], "app/core");
  assert.equal(p.files.length, 1);
  assert.equal(p.files[0].path, "main.c");
  assert.equal(p.files[0].before!.sha256, p.files[0].after!.sha256);
  assert.notEqual(p.files[0].modeBefore, p.files[0].modeAfter);
});
