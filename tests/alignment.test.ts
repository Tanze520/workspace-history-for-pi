import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { test, type TestContext } from "node:test";
import { git, makePlainGit, read, write } from "./helpers/fixture.ts";
import { createHarness, Harness } from "./helpers/harness.ts";

async function setup(t: TestContext, mode: "readonly" | "review" | "direct", hasUI = true) {
  const { root } = await makePlainGit();
  await write(root, "b.c", "B0");
  await git(root, "add", "b.c");
  await git(root, "commit", "-qm", "B0");
  const h = await createHarness({ cwd: root, mode: hasUI ? "rpc" : "print", hasUI, settings: { mode, treeRestore: mode !== "direct" } });
  t.after(async () => {
    await h.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  });
  const change = (data: string, file = "a.c") => h.runTurn(data, () => write(root, file, data));
  const go = async (turn: number) => {
    const target = h.state()!.turns[turn - 1].finalLeafId;
    await h.ctx.navigateTree(target);
    assert.equal(h.leafId, target);
  };
  const direct = async () => {
    h.choices.push("当前会话模式", "direct（直接执行）");
    await h.command("workspace-history", "settings");
    assert.equal(h.state()!.settings.mode, "direct");
  };
  return { h, root, change, go, direct };
}

for (const mode of ["readonly", "review"] as const) {
  test(`${mode}: repeated non-linked tree navigation stays quiet; disjoint file undo needs informed consent`, async t => {
    const { h, root, change, go, direct } = await setup(t, mode);
    await change("A1"); await change("B2", "b.c");
    const select = t.mock.method(h.ctx.ui, "select");
    for (let i = 0; i < 5; i++) { await go(1); await go(2); }
    await go(1);
    assert.equal(select.mock.callCount(), 0);
    assert.match(h.status!, /nav/);
    assert.equal(await read(root, "b.c"), "B2");
    const leaf = h.leafId;
    await h.command("workspace-history", "check");
    assert.match(h.log.at(-1)!.message, /一致 1 · 不一致 1.*\n! "b.c"/s);
    assert.equal(h.leafId, leaf);
    await h.command("diff");
    assert.match(h.log.at(-1)!.message, /历史快照/);
    if (mode === "readonly") await direct();
    await h.command("undo", "--files-only --dry-run");
    const preview = h.log.at(-1)!.message;
    assert.match(preview, /不一致 1/);
    const args = mode === "review" ? `--files-only --apply=${preview.match(/[0-9a-f]{64}/)![0]}` : "--files-only";
    await h.command("undo", args);
    assert.equal(await read(root, "a.c"), "A1");
    assert.equal(h.state()!.redo.length, 0);
    h.choices.push("仅恢复第 1 轮计划中的文件");
    await h.command("undo", args);
    assert.equal(await read(root, "a.c"), "int a;\n");
    assert.equal(await read(root, "b.c"), "B2");
  });
}

test("a new branch keeps the actual preimage and advertises its different baseline after reopen", async t => {
  const { h, root, change, go } = await setup(t, "direct");
  await change("9090"); await change("9999"); await go(1); await change("7777");
  assert.equal(h.state()!.turns[2].projects[0].files[0].divergentBase, true);
  await h.fire("session_shutdown", {});
  const fresh = new Harness(h.opts);
  fresh.entries.push(...h.entries);
  fresh.leafId = h.leafId;
  await fresh.start();
  try {
    await fresh.command("diff");
    assert.match(fresh.log.at(-1)!.message, /实际文件基线/);
    await fresh.command("undo", "--files-only");
    assert.equal(await read(root, "a.c"), "7777");
    fresh.choices.push("仅恢复第 3 轮计划中的文件");
    await fresh.command("undo", "--files-only");
    assert.equal(await read(root, "a.c"), "9999");
    await fresh.command("workspace-history", "check");
    assert.match(fresh.log.at(-1)!.message, /不一致 1/);
  } finally { await fresh.fire("session_shutdown", {}); }
});

test("an unlinked jump cannot silently produce a mixed state in print mode, including after restart", async t => {
  const { h, root, change, go } = await setup(t, "direct", false);
  await change("A1"); await change("B2", "b.c"); await go(1);
  await h.command("undo", "--files-only");
  assert.equal(await read(root, "a.c"), "A1");
  await h.fire("session_shutdown", {});
  const fresh = new Harness(h.opts);
  fresh.entries.push(...h.entries);
  fresh.leafId = h.leafId;
  await fresh.start();
  try {
    await fresh.command("undo", "--files-only");
    assert.match(fresh.log.at(-1)!.message, /交互界面/);
    assert.equal(await read(root, "a.c"), "A1");
    await write(root, "b.c", "B0");
    await fresh.command("workspace-history", "check");
    assert.match(fresh.log.at(-1)!.message, /一致 2 · 不一致 0/);
    assert.equal(fresh.state()!.alignment.needsCheck, false);
    // A successful diagnostic is not a reusable approval for a later edit.
    await write(root, "b.c", "B3");
    await fresh.command("undo", "--files-only");
    assert.equal(await read(root, "a.c"), "A1");
    await write(root, "b.c", "B0");
    await fresh.command("undo", "--files-only");
    assert.equal(await read(root, "a.c"), "int a;\n");
  } finally { await fresh.fire("session_shutdown", {}); }
});

test("check never follows an unsafe sibling or mistakes it for a verified absence", async t => {
  const { h, root, change, go } = await setup(t, "direct");
  await change("A1"); await change("B2", "b.c"); await go(1);
  await fs.link(`${root}/b.c`, `${root}/extra`);
  await h.command("workspace-history", "check");
  assert.match(h.log.at(-1)!.message, /未核验 1/);
  h.choices.push("仅恢复第 1 轮计划中的文件");
  await h.command("undo", "--files-only");
  assert.equal(await read(root, "a.c"), "A1");
  assert.equal(await h.state()!.store!.readJournal(), null);
});
