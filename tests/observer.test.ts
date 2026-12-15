import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { test } from "node:test";
import { createHarness } from "./helpers/harness.ts";
import { git, makePlainGit, read, write } from "./helpers/fixture.ts";

test("readonly allows capture, diff and dry-run but blocks every restore write", async () => {
  const { root } = await makePlainGit();
  const h = await createHarness({
    cwd: root,
    settings: { mode: "readonly", treeRestore: true },
  });
  try {
    await h.runTurn("edit", () => write(root, "a.c", "agent\n"));
    const turn = h.state()!.turns[0];
    const entryCount = h.entries.length;

    await h.command("undo", "--dry-run");
    assert.equal(await read(root, "a.c"), "agent\n");
    assert.equal(h.entries.length, entryCount);
    assert.equal(h.state()!.redo.length, 0);
    assert.equal(await h.state()!.store!.readJournal(), null);
    assert.match(h.log.map((entry) => entry.message).join("\n"), /[0-9a-f]{64}/);

    await h.command("undo", "--files-only");
    await h.command("redo");
    await h.command("workspace-history", "recover");
    assert.equal(await read(root, "a.c"), "agent\n");
    assert.match(h.log.map((entry) => entry.message).join("\n"), /readonly/);

    await h.command("diff");
    assert.match(h.log.map((entry) => entry.message).join("\n"), /第 1 轮/);

    await h.ctx.navigateTree(turn.userEntryId);
    assert.equal(await read(root, "a.c"), "agent\n", "readonly disables tree file restoration");
  } finally {
    await h.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("dry-run conflict leaves a third-party edit and the journal untouched", async () => {
  const { root } = await makePlainGit();
  const h = await createHarness({ cwd: root, settings: { mode: "readonly" } });
  try {
    await h.runTurn("edit", () => write(root, "a.c", "agent\n"));
    await write(root, "a.c", "external\n");
    const entryCount = h.entries.length;

    await h.command("undo", "--dry-run");
    assert.equal(await read(root, "a.c"), "external\n");
    assert.equal(h.entries.length, entryCount);
    assert.equal(await h.state()!.store!.readJournal(), null);
    assert.match(h.log.map((entry) => entry.message).join("\n"), /不一致|differs/);
  } finally {
    await h.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("dry-run rejects conversation and Git modes without navigating or writing", async () => {
  const { root } = await makePlainGit();
  const h = await createHarness({ cwd: root, settings: { mode: "readonly", treeRestore: true, gitActions: true } });
  try {
    await h.runTurn("edit", () => write(root, "a.c", "agent\n"));
    let navigations = 0;
    h.ctx.navigateTree = async () => { navigations++; return { cancelled: false }; };
    const entryCount = h.entries.length;

    await h.command("undo", "--dry-run --with-conversation");
    await h.command("undo", "--dry-run --git");
    assert.equal(navigations, 0);
    assert.equal(h.entries.length, entryCount);
    assert.equal(await read(root, "a.c"), "agent\n");
    assert.equal(await h.state()!.store!.readJournal(), null);
  } finally {
    await h.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("restore applies only the reviewed file plan and redo also needs its own digest", async () => {
  const { root } = await makePlainGit();
  const h = await createHarness({ cwd: root, settings: { mode: "review", treeRestore: true } });
  try {
    await h.runTurn("edit", () => write(root, "a.c", "agent\n"));
    await h.command("undo", "--files-only");
    assert.equal(await read(root, "a.c"), "agent\n");

    await h.command("undo", "--files-only --dry-run");
    const undoText = h.log.map((entry) => entry.message).join("\n");
    const undoDigest = undoText.match(/[0-9a-f]{64}/)?.[0];
    assert.ok(undoDigest);
    await h.command("undo", `--files-only --apply=${"0".repeat(64)}`);
    assert.equal(await read(root, "a.c"), "agent\n");
    await h.command("undo", `--files-only --apply=${undoDigest}`);
    assert.equal(await read(root, "a.c"), "int a;\n");

    await h.command("redo", "--files-only --dry-run");
    const redoText = h.log.map((entry) => entry.message).join("\n");
    const redoDigest = redoText.match(/[0-9a-f]{64}/g)?.at(-1);
    assert.ok(redoDigest);
    assert.notEqual(redoDigest, undoDigest);
    await h.command("redo", `--files-only --apply=${redoDigest}`);
    assert.equal(await read(root, "a.c"), "agent\n");
    await h.ctx.navigateTree(h.state()!.turns[0].userEntryId);
    assert.equal(await read(root, "a.c"), "agent\n", "restore mode cannot bypass apply through tree navigation");
  } finally {
    await h.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("revoking write permission in project settings blocks an already-running direct session (aliases accepted)", async () => {
  const { root } = await makePlainGit();
  const policy = (mode: string) => write(root, ".pi/settings.json", JSON.stringify({ workspaceHistoryForPi: { mode, untrackedFiles: "all", treeRestore: true, gitActions: true } }));
  await policy("legacy");
  const h = await createHarness({ cwd: root, useCompatibilityDefaults: false });
  try {
    await h.runTurn("edit", () => write(root, "a.c", "agent\n"));
    await policy("observer");
    await h.command("undo", "--files-only");
    assert.equal(await read(root, "a.c"), "agent\n");
    assert.match(h.log.map((entry) => entry.message).join("\n"), /权限范围已变更|scope changed/);
  } finally {
    await h.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("there is no shortCommands setting any more: /undo /redo /diff are always registered", async () => {
  const { root } = await makePlainGit();
  const h = await createHarness({ cwd: root, useCompatibilityDefaults: false });
  try {
    assert.deepEqual([...h.commands.keys()].sort(), ["diff", "redo", "undo", "workspace-history"]);
    await h.command("workspace-history", "status");
    assert.match(h.log.map((entry) => entry.message).join("\n"), /逻辑状态用量/);
    assert.doesNotMatch(h.log.map((entry) => entry.message).join("\n"), /shortCommands/);
  } finally {
    await h.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("untrackedFiles no refuses to treat a pre-existing excluded file as absent after git add", async () => {
  const { root } = await makePlainGit();
  await write(root, "already-here.txt", "user data\n");
  const h = await createHarness({ cwd: root, settings: { untrackedFiles: "no" } });
  try {
    await h.runTurn("add existing", async () => { await git(root, "add", "--", "already-here.txt"); });
    assert.equal(h.state()!.turns.length, 0);
    assert.equal(await read(root, "already-here.txt"), "user data\n");
    assert.match(h.log.map((entry) => entry.message).join("\n"), /Cannot prove path was absent/);
  } finally {
    await h.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("untrackedFiles no records tracked edits without capturing or deleting new files", async () => {
  const { root } = await makePlainGit();
  const h = await createHarness({ cwd: root, settings: { untrackedFiles: "no" } });
  try {
    await h.runTurn("tracked only", async () => {
      await write(root, "a.c", "agent\n");
      await write(root, "private-new.txt", "do not capture\n");
    });
    assert.equal(h.state()!.turns.length, 1, h.log.map((entry) => entry.message).join("\n"));
    const project = h.state()!.turns[0].projects[0];
    assert.equal(project.untrackedFiles, "no");
    assert.deepEqual(project.files.map((file) => file.path), ["a.c"]);

    // This is a partial record. Select the covered path explicitly instead of silently
    // treating the untracked creation as a fully reversible turn.
    await h.command("undo", "--files-only --path=a.c");
    assert.equal(await read(root, "a.c"), "int a;\n");
    assert.equal(await read(root, "private-new.txt"), "do not capture\n");
  } finally {
    await h.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  }
});
