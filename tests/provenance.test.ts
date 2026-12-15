import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { test, type TestContext } from "node:test";
import type { Settings } from "../src/types.ts";
import { makePlainGit, makeRepoWorkspace, read, write } from "./helpers/fixture.ts";
import { createHarness, Harness } from "./helpers/harness.ts";

async function fixture(t: TestContext, settings: Partial<Settings> = {}, hasUI = false, repo = false) {
  const { root } = repo ? await makeRepoWorkspace() : await makePlainGit();
  const opts = { cwd: root, hasUI, settings: { protectUserChanges: true, treeRestore: true, ...settings } };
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
  let counter = 0;
  const start = async (path: string, content: string, toolName = "write") => {
    const input = toolName === "write" ? { path, content } : { path, edits: [{ oldText: await read(root, path), newText: content }] };
    const event = { toolCallId: `call-${++counter}`, toolName, input };
    await h.fire("tool_call", event);
    return async (isError = false) => h.fire("tool_result", { ...event, isError });
  };
  const tool = async (path: string, content: string, name = "write") => {
    const finish = await start(path, content, name);
    await write(root, path, content);
    await finish();
  };
  const origin = (path: string) => h.state()!.turns.at(-1)!.projects.flatMap((p) => p.files).find((f) => f.path === path)!.origin;
  return { root, h, resume, tool, start, origin };
}

for (const operation of ["create", "rename", "delete"] as const) {
  test(`no: ${operation} inside an existing untracked directory blocks fallback after restart`, async (t) => {
    const { h, root, resume, tool } = await fixture(t, { untrackedFiles: "no", protectUserChanges: false });
    await write(root, "scratch/old", "secret");
    await write(root, "scratch/other", "still here");
    await h.runTurn("earlier", () => tool("a.c", "keep"));
    await h.runTurn("shell", async () => {
      if (operation === "create") await write(root, "scratch/new", "new");
      if (operation === "rename") await fs.rename(`${root}/scratch/old`, `${root}/scratch/new`);
      if (operation === "delete") await fs.unlink(`${root}/scratch/old`);
    });
    assert.equal(h.state()!.turns.length, 1);
    const fresh = await resume();
    for (const command of ["--files-only --dry-run", "--files-only"]) {
      await fresh.command("undo", command);
      assert.match(fresh.log.at(-1)!.message, /采集不完整/);
    }
    assert.equal(await read(root, "a.c"), "keep");
    assert.equal(fresh.state()!.redo.length, 0);
    await fresh.ctx.navigateTree(fresh.state()!.turns[0].userEntryId);
    assert.equal(await read(root, "a.c"), "keep", "tree cannot silently cross a coverage gap");
  });
}

test("partial coverage allows explicit recorded paths but never falls through to the older turn", async (t) => {
  const { h, root, resume, tool } = await fixture(t, { untrackedFiles: "no" });
  await h.runTurn("one", () => tool("a.c", "A"));
  await h.runTurn("partial", async () => {
    await tool("a.c", "B");
    await write(root, "not-captured", "private");
  });
  await h.command("undo", "--files-only");
  assert.equal(await read(root, "a.c"), "B");
  await h.command("undo", "--files-only --path=a.c");
  assert.equal(await read(root, "a.c"), "A");
  const fresh = await resume();
  await fresh.command("undo", "--files-only");
  assert.match(fresh.log.at(-1)!.message, /采集不完整/);
  assert.equal(await read(root, "a.c"), "A");
  assert.equal(await read(root, "not-captured"), "private");
});

for (const timing of ["before", "between", "after", "during write", "during edit"] as const) {
  test(`mixed: an external save breaks tool coverage (${timing})`, async (t) => {
    const { h, root, tool, start, origin, resume } = await fixture(t, {}, true);
    await h.runTurn("mixed", async () => {
      if (timing === "before") await write(root, "a.c", "human before");
      if (timing === "during write" || timing === "during edit") {
        const finish = await start("a.c", "agent", timing === "during edit" ? "edit" : "write");
        await write(root, "a.c", "agent");
        // The tool succeeded, but an editor saved before the result was sampled.
        await write(root, "a.c", "editor during");
        await finish();
      } else {
        await tool("a.c", "agent", "edit");
        if (timing === "between") await write(root, "a.c", "human between");
        await tool("a.c", "final", "edit");
        if (timing === "after") await write(root, "a.c", "editor after");
      }
    });
    assert.equal(origin("a.c"), "mixed");
    const fresh = await resume();
    const before = await read(root, "a.c"), leaf = fresh.leafId;
    await fresh.command("diff");
    assert.match(fresh.log.at(-1)!.message, /混合修改/);
    for (const args of ["--files-only", "--files-only --path=a.c", "--with-conversation", "--files-only --safe-only"]) {
      await fresh.command("undo", args);
      assert.equal(await read(root, "a.c"), before);
      assert.equal(fresh.leafId, leaf);
    }
    fresh.choices.push("文件 + 对话");
    await fresh.ctx.navigateTree(fresh.state()!.turns[0].userEntryId);
    assert.equal(await read(root, "a.c"), before);
    assert.equal(fresh.state()!.redo.length, 0);
  });
}

test("a continuous edit chain can be undone and redone; an edit after settlement still conflicts", async (t) => {
  const { h, root, tool, origin } = await fixture(t);
  await h.runTurn("success", async () => {
    await tool("a.c", "first", "edit");
    await tool("a.c", "second", "edit");
  });
  assert.equal(origin("a.c"), "tool-matched");
  assert.equal(h.state()!.turns[0].projects[0].files[0].proofVersion, 2);
  await h.command("undo", "--files-only");
  assert.equal(await read(root, "a.c"), "int a;\n");
  await h.command("redo");
  assert.equal(await read(root, "a.c"), "second");
  await write(root, "a.c", "external");
  await h.command("undo", "--files-only --safe-only");
  assert.equal(await read(root, "a.c"), "external");
});

test("a successful fuzzy edit stays unknown even after a verified write", async (t) => {
  const { h, root, tool, origin } = await fixture(t);
  await h.runTurn("fuzzy", async () => {
    const event = { toolName: "edit", toolCallId: "fuzzy", input: { path: "a.c", edits: [{ oldText: "int a;  \n", newText: "A" }] } };
    await h.fire("tool_call", event);
    await write(root, "a.c", "A");
    await h.fire("tool_result", { ...event, isError: false });
    await tool("a.c", "final");
  });
  assert.equal(origin("a.c"), "unknown");
  await h.command("undo", "--files-only --safe-only");
  assert.equal(await read(root, "a.c"), "final");
});

for (const reason of ["failed", "overlap", "missing-result", "orphan-result", "wrong-id"] as const) {
  test(`${reason} never proves exclusive tool coverage`, async (t) => {
    const { h, root, start, origin } = await fixture(t);
    await h.runTurn(reason, async () => {
      const a = reason !== "orphan-result" ? await start("a.c", "A") : undefined;
      const b = reason === "overlap" ? await start("a.c", "A") : undefined;
      await write(root, "a.c", "A");
      if (reason === "wrong-id") await h.fire("tool_result", { toolName: "write", toolCallId: "wrong", input: { path: "a.c" }, isError: false });
      if (a && reason !== "missing-result") await a(reason === "failed");
      if (b) await b();
      if (!a) await h.fire("tool_result", { toolName: "edit", toolCallId: "wrong", input: { path: "a.c" }, isError: false });
    });
    assert.notEqual(origin("a.c"), "tool-matched");
    await h.command("undo", "--files-only");
    assert.equal(await read(root, "a.c"), "A");
  });
}

test("a concurrent permission change during write is not attributed to the file tool", { skip: process.platform === "win32" }, async (t) => {
  const { h, root, start, origin } = await fixture(t);
  await fs.chmod(`${root}/a.c`, 0o644);
  await h.runTurn("chmod", async () => {
    const finish = await start("a.c", "A");
    await write(root, "a.c", "A");
    await fs.chmod(`${root}/a.c`, 0o755);
    await finish();
  });
  assert.equal(origin("a.c"), "mixed");
  await h.command("undo", "--files-only");
  assert.equal((await fs.stat(`${root}/a.c`)).mode & 0o777, 0o755);
});

test("safe-only undo and redo select the exact matching subset across repo projects and rootFiles", async (t) => {
  const { h, root, resume, tool } = await fixture(t, { rootFiles: ["Readme.txt"] }, false, true);
  await h.runTurn("both", async () => {
    await tool("app/core/main.c", "first");
    await tool("app/tools/main.c", "second");
    await write(root, "app/tools/main.c", "human");
    await tool("Readme.txt", "root");
    await write(root, "app/core/shell.c", "unknown");
  });
  await h.command("undo", "--files-only --safe-only");
  assert.equal(await read(root, "app/core/main.c"), "int app_core;\n");
  assert.equal(await read(root, "Readme.txt"), "workspace\n");
  assert.equal(await read(root, "app/tools/main.c"), "human");
  assert.equal(await read(root, "app/core/shell.c"), "unknown");
  const fresh = await resume();
  await fresh.command("diff", "--redo");
  assert.doesNotMatch(fresh.log.at(-1)!.message, /tools\/main|shell\.c/);
  await fresh.command("redo");
  assert.equal(await read(root, "app/core/main.c"), "first");
  assert.equal(await read(root, "Readme.txt"), "root");
  assert.equal(await read(root, "app/tools/main.c"), "human");
  assert.equal(await read(root, "app/core/shell.c"), "unknown");
});

test("TUI offers a safe subset and a read-only preview instead of overwriting a mixed path", async (t) => {
  const { h, root, tool } = await fixture(t, {}, true);
  await h.runTurn("mixed", async () => {
    await tool("a.c", "A");
    await tool("other", "B");
    await write(root, "other", "human");
  });
  const options: string[][] = [];
  const choices = ["查看本轮文件差异", undefined, "仅恢复工具匹配的文件"];
  h.ctx.ui.select = async (_title, labels) => { options.push(labels); return choices.shift(); };
  await h.command("undo");
  assert.ok(options[0].includes("仅恢复工具匹配的文件"));
  assert.ok(!options[0].includes("文件 + 对话"));
  assert.ok(options[1].some((label) => /other.*混合修改/.test(label)));
  assert.equal(await read(root, "a.c"), "A");
  await h.command("undo");
  assert.equal(await read(root, "a.c"), "int a;\n");
  assert.equal(await read(root, "other"), "human");
  await h.command("redo");
  assert.equal(await read(root, "a.c"), "A");
  assert.equal(await read(root, "other"), "human");
});

test("safe-only skips unversioned edit matches but honors verified legacy writes", async (t) => {
  const { h, root, tool } = await fixture(t);
  await h.runTurn("legacy", async () => {
    await tool("a.c", "edited", "edit");
    await tool("new.txt", "written");
  });
  const files = h.state()!.turns[0].projects[0].files;
  assert.equal(files.length, 2);
  for (const file of files) {
    assert.equal(file.origin, "tool-matched");
    delete file.proofVersion;
  }
  await h.command("undo", "--files-only --safe-only");
  assert.equal(await read(root, "a.c"), "edited");
  await assert.rejects(read(root, "new.txt"), { code: "ENOENT" });
});

test("legacy tool labels without proof are unknown; changed evidence invalidates a reviewed digest", async (t) => {
  const { h, root, tool } = await fixture(t, { mode: "review" });
  await h.runTurn("safe", () => tool("a.c", "A"));
  await h.command("undo", "--files-only --dry-run");
  const digest = h.log.at(-1)!.message.match(/[0-9a-f]{64}/)![0];
  const file = h.state()!.turns[0].projects[0].files[0];
  assert.equal(file.tool, "write");
  delete file.origin;
  await h.command("diff");
  assert.match(h.log.at(-1)!.message, /来源未知/);
  await h.command("undo", `--files-only --apply=${digest}`);
  assert.equal(await read(root, "a.c"), "A");
  await h.command("undo", "--files-only --safe-only --dry-run");
  assert.doesNotMatch(h.log.at(-1)!.message, /[0-9a-f]{64}/);
});

test("direct redo rechecks protection after a policy change; unknown paths need explicit confirmation", async (t) => {
  const { h, root, tool, resume } = await fixture(t, { protectUserChanges: false }, true);
  await h.runTurn("mixed", async () => { await tool("a.c", "A"); await write(root, "a.c", "human"); });
  await h.command("undo", "--files-only");
  assert.equal(await read(root, "a.c"), "int a;\n");
  await write(h.state()!.storage!.stateDir, "config.json", JSON.stringify({ protectUserChanges: true }));
  const fresh = await resume();
  assert.equal(fresh.state()!.settings.protectUserChanges, true);
  await fresh.command("redo");
  assert.equal(await read(root, "a.c"), "int a;\n");
  assert.equal(fresh.state()!.redo.length, 1);
  await fresh.runTurn("shell", () => write(root, "a.c", "shell"));
  fresh.confirms.push(false, true);
  await fresh.command("undo", "--files-only");
  assert.equal(await read(root, "a.c"), "shell");
  await fresh.command("undo", "--files-only");
  assert.equal(await read(root, "a.c"), "int a;\n");
});

test("review binds evidence to the plan, warns on mixed files and needs an explicit mixed override", async (t) => {
  const { h, root, tool } = await fixture(t, { mode: "review" });
  await h.runTurn("review", async () => { await tool("a.c", "A"); await write(root, "a.c", "human"); });
  const preview = async (cmd: string) => {
    await h.command(cmd, "--files-only --dry-run");
    const msg = h.log.at(-1)!.message;
    assert.match(msg, /混合修改/);
    assert.match(msg, /--allow-mixed/);
    return msg.match(/[a-f0-9]{64}/)![0];
  };
  const digest = await preview("undo");
  await h.command("undo", `--files-only --apply=${digest}`);
  assert.equal(await read(root, "a.c"), "human");
  await h.command("undo", `--files-only --allow-mixed --apply=${digest}`);
  assert.equal(await read(root, "a.c"), "int a;\n");
  const redo = await preview("redo");
  await h.command("redo", `--files-only --apply=${redo}`);
  assert.equal(await read(root, "a.c"), "int a;\n");
  await h.command("redo", `--files-only --allow-mixed --apply=${redo}`);
  assert.equal(await read(root, "a.c"), "human");
});
