import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { git, makeRepoWorkspace, write } from "./helpers/fixture.ts";
import { Harness, createHarness, type Harness as H } from "./helpers/harness.ts";
import { undoLabels } from "../src/ui.ts";

async function setup(hasUI = true): Promise<{ root: string; core: string; h: H }> {
  const ws = await makeRepoWorkspace(["app/core", "app/tools"]);
  const core = path.join(ws.root, "app/core");
  const h = await createHarness({ cwd: ws.root, hasUI, settings: { treeRestore: true } });
  assert.ok(h.state()!.ready, h.state()!.reason);
  return { root: ws.root, core, h };
}

const read = (core: string, rel = "main.c") => fs.readFile(path.join(core, rel), "utf8");
const logs = (h: H) => h.log.map((l) => l.message).join("\n");

test("/tree 向后导航：文件跟随回到轮前；向前导航：文件重放", async () => {
  const { core, h } = await setup();
  await h.runTurn("one", () => write(core, "main.c", "v1\n"));
  await h.runTurn("two", () => write(core, "main.c", "v2\n"));
  const [t1, t2] = h.state()!.turns;
  h.choices.push(undoLabels().filesConv);
  await h.ctx.navigateTree(t1.userEntryId);
  assert.equal(h.leafId, null);
  assert.equal(await read(core), "int app_core;\n", "两轮都被撤销");
  h.choices.push(undoLabels().filesConv);
  await h.ctx.navigateTree(t2.finalLeafId);
  assert.equal(h.leafId, t2.finalLeafId);
  assert.equal(await read(core), "v2\n", "两轮重放");
});

test("/tree 无文件变化时直接放行，不弹选择", async () => {
  const { core, h } = await setup();
  await h.runTurn("noop");
  await h.runTurn("noop2");
  const leaf = h.leafId;
  await h.ctx.navigateTree("e1");
  assert.equal(h.leafId, null);
  assert.equal(h.choices.length, 0);
  assert.equal(await read(core), "int app_core;\n");
});

test("/tree 脏冲突：降级为仅对话，文件不动", async () => {
  const { core, h } = await setup();
  await h.runTurn("one", () => write(core, "main.c", "v1\n"));
  await write(core, "main.c", "user\n");
  const t1 = h.state()!.turns[0];
  h.choices.push(undoLabels().filesConv, undoLabels().conv);
  await h.ctx.navigateTree(t1.userEntryId);
  assert.equal(h.leafId, null);
  assert.equal(await read(core), "user\n");
  assert.match(logs(h), /当前内容与记录不一致/);
});

test("/tree 取消：导航被取消", async () => {
  const { h } = await setup();
  const core = path.join(h.opts.cwd, "app/core");
  await h.runTurn("one", () => write(core, "main.c", "v1\n"));
  const t1 = h.state()!.turns[0];
  const leaf = h.leafId;
  h.choices.push(undoLabels().cancel);
  const result = await h.ctx.navigateTree(t1.userEntryId);
  assert.equal(result.cancelled, true);
  assert.equal(h.leafId, leaf);
});

test("/tree 涉及 git 变化的轮次：文件恢复但不执行 git 动作", async () => {
  const { core, h } = await setup();
  await h.runTurn("branch", async () => {
    await git(core, "checkout", "-q", "-b", "feature");
    await write(core, "main.c", "on feature\n");
  });
  const t1 = h.state()!.turns[0];
  h.choices.push(undoLabels().filesConv);
  await h.ctx.navigateTree(t1.userEntryId);
  assert.equal(await read(core), "int app_core;\n");
  assert.equal((await git(core, "rev-parse", "--abbrev-ref", "HEAD")).trim(), "feature", "HEAD 不动");
});

test("非 TUI（print/rpc）下 /tree 自动跟随文件，冲突时跳过并提示", async () => {
  const { core, h } = await setup(false);
  await h.runTurn("one", () => write(core, "main.c", "v1\n"));
  const t1 = h.state()!.turns[0];
  await h.ctx.navigateTree(t1.userEntryId);
  assert.equal(await read(core), "int app_core;\n");
  await h.ctx.navigateTree(t1.finalLeafId);
  assert.equal(await read(core), "v1\n");
  await write(core, "main.c", "user\n");
  await h.ctx.navigateTree(t1.userEntryId);
  assert.equal(await read(core), "user\n");
  assert.match(logs(h), /文件未跟随对话恢复/);
});

test("Harness 自身：未注册的 hook 事件抛错", async () => {
  const { h } = await setup();
  await assert.rejects(h.fire("unknown_event", {}), /no handler/);
});
