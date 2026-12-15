import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { test, type TestContext } from "node:test";
import { fileLabel, renderFilePatch, summarizeTurn } from "../src/diff.ts";
import type { Settings } from "../src/types.ts";
import { makePlainGit, makeRepoWorkspace, read, write } from "./helpers/fixture.ts";
import { createHarness, Harness } from "./helpers/harness.ts";

async function setup(t: TestContext, settings: Partial<Settings> = {}, multi = false) {
  const { root } = multi ? await makeRepoWorkspace() : await makePlainGit();
  const opts = { cwd: root, settings: { treeRestore: true, ...settings } };
  let h = await createHarness(opts);
  t.after(async () => {
    await h.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  });
  const resume = async () => {
    await h.fire("session_shutdown", {});
    const next = new Harness(opts);
    next.entries.push(...h.entries);
    next.leafId = h.leafId;
    h = next;
    await h.start();
    return h;
  };
  const change = (data: string) => h.runTurn(data, () => write(root, "a.c", data));
  return { h, root, change, resume };
}

async function reviewed(h: Harness, command: string, selector = "") {
  const args = `--files-only ${selector}`;
  await h.command(command, `${args} --dry-run`);
  const digest = h.log.at(-1)?.message.match(/[0-9a-f]{64}/)?.[0];
  assert.ok(digest, h.log.at(-1)?.message);
  await h.command(command, `${args} --apply=${digest}`);
}

for (const mode of ["review", "direct"] as const) {
  test(`${mode}: a new prompt clears redo eligibility, not the file application state (including restart)`, async (t) => {
    const { h, root, change, resume } = await setup(t, { mode });
    await change("A"); await change("B");
    const undo = (ui: Harness) => mode === "review" ? reviewed(ui, "undo") : ui.command("undo", "--files-only");
    await undo(h);
    assert.equal(await read(root, "a.c"), "A");
    await h.runTurn("explain only");
    const fresh = await resume();
    assert.equal(fresh.state()!.redo.length, 0);
    await fresh.command("diff", "--undo");
    assert.match(fresh.log.at(-1)!.message, /第 1 轮/);
    await undo(fresh);
    assert.equal(await read(root, "a.c"), "int a;\n");
    await fresh.command("diff", "--redo");
    assert.match(fresh.log.at(-1)!.message, /第 1 轮/);
  });
}

test("direct: malformed flags, a mismatched redo mode and unverified --apply never navigate or write", async (t) => {
  const { h, root, change } = await setup(t);
  await change("B");
  const digest = "0".repeat(64);
  await h.command("undo", `--files-only --apply=${digest}`);
  assert.equal(await read(root, "a.c"), "B");
  await h.command("undo", "--with-conversation");
  const leaf = h.leafId;
  for (const args of ["--dryrun", "--conv-only", "--files-only", "--git", "--files-only --conv-only", `--apply=${digest}`]) {
    await h.command("redo", args);
    assert.equal(h.leafId, leaf, args);
    assert.equal(h.state()!.redo.length, 1);
    assert.equal(await read(root, "a.c"), "int a;\n");
  }
  await h.command("redo");
  assert.equal(await read(root, "a.c"), "B");
});

test("a failed capture is a durable barrier, not a pointer to the previous successful change", async (t) => {
  const { h, root, change, resume } = await setup(t, { maxFileBytes: 32 });
  await change("kept");
  await h.runTurn("overflow", () => write(root, ".gitignore", "x".repeat(128)));
  assert.equal(h.state()!.turns.length, 1);
  const fresh = await resume();
  for (const command of ["--files-only --dry-run", "--files-only"]) {
    await fresh.command("undo", command);
    assert.match(fresh.log.at(-1)!.message, /采集不完整/);
  }
  assert.equal(await read(root, "a.c"), "kept");
  assert.equal(fresh.state()!.redo.length, 0);
  await fs.rm(`${root}/.gitignore`);
  await change("C");
  await fresh.command("undo", "--files-only");
  assert.equal(await read(root, "a.c"), "kept");
  await fresh.command("undo", "--files-only");
  assert.match(fresh.log.at(-1)!.message, /采集不完整/);
});

test("file recovery advances the undo frontier even after a crash before recording progress", async (t) => {
  const { h, root, change, resume } = await setup(t);
  await change("one"); await change("two");
  const store = h.state()!.store!;
  t.mock.method(store, "writeJournal", async () => { throw new Error("interrupted"); }, { times: 1 });
  await h.command("undo", "--files-only");
  assert.equal((await store.readJournal())?.fileTurn?.kind, "undo");
  assert.equal(await read(root, "a.c"), "one");
  const fresh = await resume();
  await fresh.command("workspace-history", "recover");
  assert.equal(await fresh.state()!.store!.readJournal(), null);
  assert.equal(fresh.state()!.redo.length, 0);
  await fresh.command("undo", "--files-only");
  assert.equal(await read(root, "a.c"), "int a;\n");
});

for (const policy of ["no", "agent"] as const) test(`${policy}: an excluded shell creation cannot silently undo the preceding edit`, async (t) => {
  const { h, root, change } = await setup(t, { untrackedFiles: policy });
  await change("keep");
  await h.runTurn("create", () => write(root, "new.txt", "contents"));
  await h.command("undo", "--files-only");
  assert.equal(await read(root, "a.c"), "keep");
  assert.equal(await read(root, "new.txt"), "contents");
  assert.match(h.log.at(-1)!.message, /采集不完整/);
});

test("pure conversation undo and redo survive restart without opting into /tree writes", async (t) => {
  const { h, root, change, resume } = await setup(t, { treeRestore: false, conversationRestore: true, fileRestore: false, undoDefault: "conversation" });
  await change("A");
  const first = h.leafId;
  await h.runTurn("talk");
  const talk = h.branch(h.leafId).findLast((e) => e.type === "message")!.id;
  await h.command("undo");
  assert.equal(h.editorText, "talk");
  assert.equal(h.branch(h.leafId).at(-2)?.id, first);
  const fresh = await resume();
  await fresh.command("redo", "--conv-only");
  assert.ok(fresh.branch(fresh.leafId).some((e) => e.id === talk));
  await fresh.command("undo", "--files-only");
  assert.equal(await read(root, "a.c"), "A");
  await fresh.ctx.navigateTree(fresh.state()!.turns[0].userEntryId);
  assert.equal(await read(root, "a.c"), "A");
});

test("selective review undo in two repositories: digest binds selection; redo uses only the original subset", async (t) => {
  const { h, root, resume } = await setup(t, { mode: "review" }, true);
  const a = "app/core/main.c", b = "app/tools/main.c";
  await h.runTurn("both", async () => { await write(root, a, "one"); await write(root, b, "two"); });
  await h.command("undo", "--files-only --project=app/core --dry-run");
  const digest = h.log.at(-1)!.message.match(/[0-9a-f]{64}/)![0];
  await h.command("undo", `--files-only --path=${b} --apply=${digest}`);
  assert.equal(await read(root, b), "two");
  await h.command("undo", `--files-only --project=app/core --apply=${digest}`);
  assert.equal(await read(root, a), "int app_core;\n");
  assert.equal(await read(root, b), "two");
  const fresh = await resume();
  await fresh.command("diff", "--undo");
  assert.doesNotMatch(fresh.log.at(-1)!.message, /app\/core/);
  await reviewed(fresh, "undo", `--path=${b}`);
  assert.equal(await read(root, b), "int app_tools;\n");
  await reviewed(fresh, "redo");
  assert.equal(await read(root, a), "int app_core;\n");
  assert.equal(await read(root, b), "two");
  await reviewed(fresh, "redo");
  assert.equal(await read(root, a), "one");
});

test("guard protects unconfirmed paths, allows a successful explicit write; ignored failures are not proof", async (t) => {
  const { h, root } = await setup(t, { protectUserChanges: true });
  await h.runTurn("mixed", async () => {
    await write(root, "a.c", "editor");
    await h.fire("tool_result", { toolName: "edit", input: { path: "a.c" }, isError: true });
    const input = { path: "new.c", content: "agent" };
    await h.fire("tool_call", { toolName: "write", input });
    await write(root, "new.c", "agent");
    await h.fire("tool_result", { toolName: "write", input, isError: false });
  });
  await h.command("undo", "--files-only");
  assert.equal(await read(root, "new.c"), "agent");
  assert.match(h.log.at(-1)!.message, /a\.c/);
  await h.command("undo", "--files-only --path=new.c");
  await assert.rejects(read(root, "new.c"), { code: "ENOENT" });
  assert.equal(await read(root, "a.c"), "editor");
});

test("agent policy: tool preimages, file selection and confirmation integrate without recording shell-only content", async (t) => {
  const { h, root } = await setup(t, { protectUserChanges: true, untrackedFiles: "agent" });
  await h.runTurn("create", async () => {
    const input = { path: "src/new.c", content: "agent" };
    await h.fire("tool_call", { toolName: "write", input });
    await write(root, input.path, input.content);
    await h.fire("tool_result", { toolName: "write", input, isError: false });
    await write(root, "unconfirmed", "private");
  });
  assert.deepEqual(h.state()!.turns[0].projects[0].files.map((f) => f.path), ["src/new.c"]);
  await h.command("undo", "--files-only");
  assert.equal(await read(root, "src/new.c"), "agent", "an incomplete turn is not automatically restored");
  await h.command("undo", "--files-only --safe-only");
  await assert.rejects(read(root, "src/new.c"), { code: "ENOENT" });
  assert.equal(await read(root, "unconfirmed"), "private");
});

test("mode-only edits show both permissions in summary and patch", { skip: process.platform === "win32" }, async (t) => {
  const { h, root } = await setup(t);
  await fs.chmod(`${root}/a.c`, 0o644);
  await h.runTurn("chmod", () => fs.chmod(`${root}/a.c`, 0o755));
  const { store, git, turns } = h.state()!;
  const entry = (await summarizeTurn(store!, git!, turns[0])).files[0];
  assert.match(fileLabel(entry, 0), /100644.*100755/);
  assert.deepEqual(await renderFilePatch(store!, git!, entry), ["old mode 100644", "new mode 100755"]);
});
