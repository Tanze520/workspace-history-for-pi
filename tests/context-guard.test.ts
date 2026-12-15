import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { makeRepoWorkspace, write } from "./helpers/fixture.ts";
import { createHarness } from "./helpers/harness.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function sourceFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await sourceFiles(p)));
    else if (/\.(ts|mjs|js)$/.test(e.name)) out.push(p);
  }
  return out;
}

async function readAll(dir: string): Promise<Array<{ file: string; text: string }>> {
  const files = [...(await sourceFiles(path.join(ROOT, "src"))), ...(await sourceFiles(path.join(ROOT, "extensions")))];
  const out: Array<{ file: string; text: string }> = [];
  for (const f of files) out.push({ file: path.relative(ROOT, f), text: await fs.readFile(f, "utf8") });
  return out;
}

test("铁律：源码中不存在会进入模型上下文的 API", async () => {
  const forbidden = ["registerTool", "sendMessage", "sendUserMessage", "setSystemPrompt", "systemPrompt", "setActiveTools", "on("];
  const all = await readAll(ROOT);
  for (const { file, text } of all) {
    for (const token of forbidden.slice(0, 6)) {
      assert.equal(text.includes(token), false, `${file} 含有禁止的 API：${token}`);
    }
  }
  // Only the extension entry point and controller may register Pi event handlers.
  for (const { file, text } of all) {
    if (file.endsWith("controller.ts") || file.endsWith("index.ts")) continue;
    // Stream data/error handlers (in particular stdin EPIPE) are not pi events.
    assert.equal(/\bpi\s*\.\s*on\s*\(/.test(text), false, `${file} 不应直接注册 pi 事件`);
  }
  // Keep session markers in the wsfp: namespace.
  for (const { file, text } of all) {
    for (const m of text.matchAll(/appendEntry\(\s*([^,)]+)/g)) {
      const arg = m[1].trim();
      if (arg.startsWith("customType:")) continue; // Skip the method signature, not a call site.
      assert.ok(arg === "ANCHOR_TURN" || arg === "ANCHOR_REDO" || /^"wsfp:/.test(arg), `${file}: appendEntry 必须使用 wsfp: custom type，实际为 ${arg}`);
    }
  }
});

test("铁律：写仓库的 git 子命令只允许出现在 git-actions.ts，且仅限三条", async () => {
  const all = await readAll(ROOT);
  const writeTokens = ["[\"reset\"", "[\"checkout\"", "[\"update-index\"", "[\"commit\"", "[\"stash\"", "[\"push\"", "[\"branch\"", "[\"add\"", "[\"rm\"", "[\"mv\"", "[\"clean\"", "[\"merge\"", "[\"rebase\"", "[\"tag\"", "[\"switch\""];
  for (const { file, text } of all) {
    if (file.endsWith("git-actions.ts")) continue;
    for (const t of writeTokens) {
      // Allow only the read-only branch -r --contains query in git.ts.
      if (file === path.join("src", "git.ts") && t === '["branch"') {
        assert.equal(text.replaceAll('["branch", "-r", "--contains"', '').includes(t), false, "git.ts 只允许只读 branch -r --contains");
        continue;
      }
      assert.equal(text.includes(t), false, `${file} 含有 git 写命令 ${t}`);
    }
  }
  const ga = all.find((x) => x.file.endsWith("git-actions.ts"))!.text;
  assert.ok(ga.includes('["reset", "--soft"'));
  assert.ok(ga.includes('["checkout", "--no-overwrite-ignore"'));
  assert.ok(!ga.includes('["checkout", "-f"'), "恢复不能强制丢弃工作区改动");
  assert.ok(ga.includes('["update-index", "-z", "--index-info"'));
  for (const t of ["[\"commit\"", "[\"stash\"", "[\"push\"", "[\"branch\"", "[\"add\"", "[\"rm\"", "[\"mv\"", "[\"clean\"", "[\"merge\"", "[\"rebase\"", "[\"switch\""]) {
    assert.equal(ga.includes(t), false, `git-actions.ts 不应包含 ${t}`);
  }
});

test("铁律：hook 不修改模型上下文（session_before_tree 仅允许 cancel）", async () => {
  const ws = await makeRepoWorkspace();
  const core = path.join(ws.root, "app/core");
  const h = await createHarness({ cwd: ws.root });
  await h.runTurn("edit", () => write(core, "main.c", "changed\n"));
  await h.command("undo", "--files-only");
  await h.ctx.navigateTree("e1");
  await h.ctx.navigateTree(h.entries.at(-1)!.id);
  await h.command("redo");
  await h.fire("session_shutdown", {});
  for (const { event, result } of h.hookReturns) {
    if (event === "session_before_tree") assert.ok(result === undefined || (result as { cancel?: boolean }).cancel === true, `${event}: ${JSON.stringify(result)}`);
    else assert.equal(result, undefined, `${event} 应返回 undefined，实际 ${JSON.stringify(result)}`);
  }
  const events = new Set(h.hookReturns.map((r) => r.event));
  for (const e of ["session_start", "before_agent_start", "tool_call", "agent_settled", "session_before_tree", "session_tree", "session_shutdown"]) assert.ok(events.has(e), `缺少事件 ${e}`);
});
