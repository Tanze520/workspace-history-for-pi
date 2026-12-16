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
  const resume = async (hasUI = false) => {
    await h.fire("session_shutdown", {});
    const next = new Harness({ ...opts, hasUI });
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

async function interrupt(h: Harness, change?: () => Promise<void>) {
  await h.fire("before_agent_start", { messageType: "user", prompt: "interrupted" });
  h.addUser("interrupted");
  if (change) {
    await h.fire("tool_call", { toolName: "bash" });
    await change();
  }
  h.addAssistant("aborted");
  await h.fire("agent_settled", { aborted: true });
}

test("an aborted empty turn survives restart and only offers conversation undo at the tip", async (t) => {
  const { h, root, change, resume } = await setup(t, { conversationRestore: true, treeRestore: false });
  await change("A");
  await interrupt(h);
  const fresh = await resume(true);
  assert.equal(fresh.state()!.turns.length, 1);
  assert.equal(fresh.state()!.observations[0].status, "empty");
  assert.equal(fresh.state()!.observations[0].aborted, true);
  fresh.choices.push("仅对话");
  const select = t.mock.method(fresh.ctx.ui, "select");
  await fresh.command("undo");
  const [title, choices] = select.mock.calls[0].arguments;
  assert.match(title, /第 2 轮.*已中断/);
  assert.deepEqual(choices, ["仅对话", "取消"]);
  assert.equal(await read(root, "a.c"), "A");
  assert.equal(fresh.state()!.redo.at(-1)?.mode, "conv");
  await fresh.command("undo", "--files-only");
  assert.equal(await read(root, "a.c"), "int a;\n");
});

test("aborting after a write keeps that turn selectable instead of falling back to the previous write", async (t) => {
  const { h, root, change, resume } = await setup(t);
  await change("A");
  await interrupt(h, () => write(root, "a.c", "B"));
  const fresh = await resume(true);
  fresh.choices.push("仅文件");
  const select = t.mock.method(fresh.ctx.ui, "select");
  await fresh.command("undo");
  assert.match(select.mock.calls[0].arguments[0], /第 2 轮.*已中断/);
  assert.equal(fresh.state()!.turns[1].aborted, true);
  assert.equal(await read(root, "a.c"), "A");
});

test("file defaults, explicit selectors and non-interactive clients cannot silently skip empty turns", async (t) => {
  const { h, root, change, resume } = await setup(t, { undoDefault: "files", conversationRestore: false });
  await change("A");
  await h.runTurn("explain");
  await interrupt(h);
  for (const args of ["", "--files-only", "--files-only --path=a.c", "--files-only --project=."]) {
    await h.command("undo", args);
    assert.equal(await read(root, "a.c"), "A", args);
    assert.match(h.log.at(-1)!.message, /第 3 轮.*第 1 轮/);
    assert.equal(h.state()!.redo.length, 0);
    assert.equal(h.state()!.undone.size, 0);
  }
  await h.command("undo", "--files-only --dry-run");
  assert.match(h.log.at(-1)!.message, /第 3 轮.*第 1 轮/);
  const fresh = await resume(true);
  const select = t.mock.method(fresh.ctx.ui, "select");
  for (const choice of [undefined, "仅文件", "取消", "确认撤销第 2 轮文件", "查看第 1 轮差异"]) {
    if (choice) fresh.choices.push(choice);
    await fresh.command("undo");
    assert.equal(await read(root, "a.c"), "A");
    assert.equal(fresh.state()!.redo.length, 0);
  }
  const [title, choices] = select.mock.calls[0].arguments;
  assert.match(title, /第 3 轮.*已中断.*第 1 轮/);
  assert.deepEqual(choices, ["取消", "查看第 1 轮差异", "确认撤销第 1 轮文件"]);
  assert.match(fresh.log.at(-1)!.message, /第 1 轮/);
  fresh.choices.push("确认撤销第 1 轮文件");
  await fresh.command("undo", "--files-only --path=a.c");
  assert.equal(await read(root, "a.c"), "int a;\n");
  await fresh.command("redo");
  assert.equal(await read(root, "a.c"), "A");
});

test("a plain question needs a cancel-first, numbered file choice even with conversation restore disabled", async (t) => {
  const { h, root, change, resume } = await setup(t, { treeRestore: false });
  await change("A");
  await h.runTurn("question");
  const marker = h.state()!.observations[0];
  assert.equal(marker.aborted, false);
  delete marker.aborted; // Older observations did not distinguish interruptions.
  const fresh = await resume(true);
  fresh.choices.push("仅文件");
  await fresh.command("undo");
  assert.equal(await read(root, "a.c"), "A");
  fresh.choices.push("确认撤销第 1 轮文件");
  await fresh.command("undo");
  assert.equal(await read(root, "a.c"), "int a;\n");
});

test("safe-only is not cross-turn consent; a new prompt before journal publication invalidates even explicit consent", async (t) => {
  const { h, root, resume } = await setup(t, { protectUserChanges: true });
  await h.runTurn("write", async () => {
    const input = { path: "a.c", content: "A" };
    await h.fire("tool_call", { toolName: "write", input });
    await write(root, input.path, input.content);
    await h.fire("tool_result", { toolName: "write", input, isError: false });
  });
  await interrupt(h);
  const args = "--files-only --safe-only";
  await h.command("undo", args);
  assert.match(h.log.at(-1)!.message, /第 2 轮.*第 1 轮/);
  assert.equal(await read(root, "a.c"), "A");
  const fresh = await resume(true);
  const store = fresh.state()!.store!;
  const readJournal = store.readJournal.bind(store);
  const publish = t.mock.method(store, "beginJournal");
  t.mock.method(fresh.ctx.ui, "select", async () => {
    t.mock.method(store, "readJournal", async () => {
      fresh.addUser("new prompt during final preflight");
      return readJournal();
    }, { times: 1 });
    return "确认撤销第 1 轮文件";
  });
  await fresh.command("undo", args);
  assert.match(fresh.log.at(-1)!.message, /对话位置已变化/);
  assert.equal(publish.mock.callCount(), 0);
  assert.equal(await read(root, "a.c"), "A");
});

test("review binds the digest to the current turn and still needs a separate cross-turn choice", async (t) => {
  const { h, root, change, resume } = await setup(t, { mode: "review" });
  await change("A");
  const preview = async () => {
    await h.command("undo", "--files-only --dry-run");
    const digest = h.log.at(-1)!.message.match(/[0-9a-f]{64}/)?.[0];
    assert.ok(digest);
    return digest;
  };
  const before = await preview();
  await interrupt(h);
  const interrupted = await preview();
  assert.notEqual(interrupted, before);
  await h.runTurn("another question");
  const latest = await preview();
  assert.notEqual(latest, interrupted);
  await h.command("undo", "--files-only --apply=" + latest);
  assert.equal(await read(root, "a.c"), "A");
  const fresh = await resume(true);
  fresh.choices.push("确认撤销第 1 轮文件");
  await fresh.command("undo", "--files-only --apply=" + interrupted);
  assert.equal(await read(root, "a.c"), "A");
  assert.equal(fresh.choices.length, 1);
  await fresh.command("undo", "--files-only --apply=" + latest);
  assert.equal(await read(root, "a.c"), "int a;\n");
});

test("unrecorded intervening prompts cannot be authorized as empty turns", async (t) => {
  const { h, root, change, resume } = await setup(t);
  await change("A");
  h.addUser("outside capture");
  h.addAssistant();
  await h.runTurn("recorded question");
  const fresh = await resume(true);
  fresh.choices.push("确认撤销第 1 轮文件");
  await fresh.command("undo", "--files-only");
  assert.equal(await read(root, "a.c"), "A");
  assert.equal(fresh.choices.length, 1);
});

test("a changed branch during the cross-turn dialog invalidates approval", async (t) => {
  const { h, root, change, resume } = await setup(t);
  await change("A");
  await interrupt(h);
  const fresh = await resume(true);
  t.mock.method(fresh.ctx.ui, "select", async () => {
    fresh.addUser("new prompt");
    return "确认撤销第 1 轮文件";
  });
  await fresh.command("undo", "--files-only");
  assert.equal(await read(root, "a.c"), "A");
  assert.equal(fresh.state()!.redo.length, 0);
  assert.equal(await fresh.state()!.store!.readJournal(), null);
});

for (const mode of ["review", "direct"] as const) {
  test(`${mode}: a new prompt clears redo eligibility, not the file application state (including restart)`, async (t) => {
    const { h, root, change, resume } = await setup(t, { mode });
    await change("A"); await change("B");
    const undo = (ui: Harness) => mode === "review" ? reviewed(ui, "undo") : ui.command("undo", "--files-only");
    await undo(h);
    assert.equal(await read(root, "a.c"), "A");
    await h.runTurn("explain only");
    const fresh = await resume(true);
    assert.equal(fresh.state()!.redo.length, 0);
    await fresh.command("diff", "--undo");
    assert.match(fresh.log.at(-1)!.message, /第 1 轮/);
    fresh.choices.push("确认撤销第 1 轮文件");
    await undo(fresh);
    assert.equal(await read(root, "a.c"), "int a;\n");
    await fresh.command("diff", "--redo");
    assert.match(fresh.log.at(-1)!.message, /第 1 轮/);
  });
}

for (const treeRestore of [false, true]) {
  test(`treeRestore=${treeRestore}: returning to an assistant node cannot resurrect an undone turn`, async (t) => {
    const { h, root, change, resume } = await setup(t, { treeRestore });
    await change("A"); await change("B");
    const leaf = h.state()!.turns[1].finalLeafId;
    await h.command("undo", "--files-only");
    await h.runTurn("explain");
    await h.ctx.navigateTree(leaf);
    assert.equal(h.leafId, leaf);
    await h.command("diff", "--undo");
    assert.match(h.log.at(-1)!.message, /第 1 轮/);
    const fresh = await resume(true);
    assert.equal(fresh.state()!.redo.length, 0);
    fresh.choices.push("确认撤销第 1 轮文件");
    await fresh.command("undo", "--files-only");
    assert.equal(await read(root, "a.c"), "int a;\n");
  });
}

test("independent navigation retires redo durably even when revisiting the same marker", async (t) => {
  const { h, root, change, resume } = await setup(t, { treeRestore: false });
  await change("A"); await change("B");
  await h.command("undo", "--files-only");
  const marker = h.leafId!;
  await h.ctx.navigateTree(h.state()!.turns[0].finalLeafId);
  await h.ctx.navigateTree(marker);
  const fresh = await resume(true);
  assert.equal(fresh.state()!.redo.length, 0);
  await fresh.command("redo");
  assert.equal(await read(root, "a.c"), "A");
  fresh.choices.push("确认撤销第 1 轮文件");
  await fresh.command("undo", "--files-only");
  assert.equal(await read(root, "a.c"), "int a;\n");
  const newer = await resume();
  await newer.command("redo");
  assert.equal(await read(root, "a.c"), "A", "a newer undo still has its own redo");
});

test("partial undo survives tree navigation even when the target branch lacks the latest marker", async (t) => {
  const { h, root, change, resume } = await setup(t);
  await change("A");
  await h.runTurn("two", async () => { await write(root, "a.c", "B"); await write(root, "b.c", "new"); });
  const leaf = h.state()!.turns[1].finalLeafId;
  await h.command("undo", "--files-only --path=a.c");
  await h.runTurn("chat");
  await h.ctx.navigateTree(leaf);
  const fresh = await resume();
  await fresh.command("diff", "--undo");
  assert.doesNotMatch(fresh.log.at(-1)!.message, /a\.c/);
  await fresh.command("undo", "--files-only");
  await assert.rejects(read(root, "b.c"), { code: "ENOENT" });
  assert.equal(await read(root, "a.c"), "A");
});

for (const policy of ["agent", "no"] as const) {
  test(`${policy}: shell editing an existing same-size untracked path does not undo the previous turn`, async (t) => {
    const { h, root, change, resume } = await setup(t, { untrackedFiles: policy });
    await write(root, "notes", "old");
    await change("A");
    await h.runTurn("shell", async () => {
      await write(root, "replacement", "new");
      await fs.rename(`${root}/replacement`, `${root}/notes`);
    });
    const fresh = await resume();
    await fresh.command("undo", "--files-only");
    assert.match(fresh.log.at(-1)!.message, /采集不完整/);
    assert.equal(await read(root, "a.c"), "A");
    assert.equal(await read(root, "notes"), "new");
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
  const fresh = await resume(true);
  await fresh.command("workspace-history", "recover");
  assert.equal(await fresh.state()!.store!.readJournal(), null);
  assert.equal(fresh.state()!.redo.length, 0);
  fresh.choices.push("确认撤销第 1 轮文件");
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
