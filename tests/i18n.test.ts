import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { makeRepoWorkspace, write } from "./helpers/fixture.ts";
import { Harness, createHarness, type Harness as H } from "./helpers/harness.ts";
import { detectLang, setLang, t } from "../src/i18n.ts";
import { displayWidth, truncateWidth, wrapPlain } from "../src/util.ts";
import { undoLabels } from "../src/ui.ts";

const logs = (h: H) => h.log.map((l) => l.message).join("\n");

test("t() 随语言切换；插值在两种语言下都生效", () => {
  setLang("zh");
  assert.equal(t("undo.cancel"), "取消");
  assert.equal(t("summary.restored", { n: 3 }), "3 个文件恢复");
  setLang("en");
  assert.equal(t("undo.cancel"), "Cancel");
  assert.equal(t("summary.restored", { n: 3 }), "3 restored");
  assert.equal(undoLabels().filesConvGit, "Files + conversation + git state");
  setLang("zh");
});

test("detectLang：zh_* → zh，其它 → en，缺失 → zh", () => {
  assert.equal(detectLang({ LANG: "zh_CN.UTF-8" }), "zh");
  assert.equal(detectLang({ LC_ALL: "C", LANG: "zh_CN.UTF-8" }), "en");
  assert.equal(detectLang({ LANG: "en_US.UTF-8" }), "en");
  assert.equal(detectLang({}), "zh");
});

test("显示宽度：CJK 记 2 列，折行/截断按显示宽度", () => {
  assert.equal(displayWidth("abc"), 3);
  assert.equal(displayWidth("中文"), 4);
  assert.equal(displayWidth("a中"), 3);
  assert.deepEqual(wrapPlain("中文字符abc", 6), ["中文字", "符abc"]);
  assert.equal(truncateWidth("中文中文中文", 7), "中文中…"); // 3 个宽字符占 6 列 + 省略号
  assert.equal(truncateWidth("abcdefg", 7), "abcdef…");
});

test("/workspace-history lang en：立即切换为英文并写入项目 config.json；重启后保持", async () => {
  const ws = await makeRepoWorkspace();
  const core = path.join(ws.root, "app/core");
  const h = await createHarness({ cwd: ws.root });
  await h.runTurn("edit", () => write(core, "main.c", "changed\n"));
  await h.command("workspace-history", "lang en");
  assert.match(logs(h), /language set to English/);
  const cfg = JSON.parse(await fs.readFile(path.join(h.state()!.storage!.stateDir, "config.json"), "utf8"));
  assert.equal(cfg.language, "en");
  await h.command("workspace-history", "status");
  assert.match(logs(h), /Workspace history: enabled/);
  assert.match(logs(h), /Language: English/);
  await h.command("undo", "--files-only");
  assert.match(logs(h), /Files restored: 1 restored, 0 created, 0 deleted/);
  // 新会话（同一状态目录）读取 config.json → 英文
  await h.fire("session_shutdown", {});
  const h2 = new Harness({ cwd: ws.root });
  h2.entries.push(...h.entries);
  h2.leafId = h.leafId;
  await h2.start();
  await h2.command("redo");
  assert.match(logs(h2), /Files redone: 1 restored/);
  await h2.command("workspace-history", "lang zh");
  assert.match(logs(h2), /语言已切换为中文/);
});

test("settings.json 的 language 在没有 config.json 时生效；非法值给出用法", async () => {
  const ws = await makeRepoWorkspace();
  await write(ws.root, ".pi/settings.json", JSON.stringify({ workspaceHistoryForPi: { language: "en" } }));
  const h = await createHarness({ cwd: ws.root });
  await h.command("workspace-history", "lang fr");
  assert.match(logs(h), /Usage: \/workspace-history on\|off\|lang zh\|en\|status/);
  await h.command("workspace-history", "status");
  assert.match(logs(h), /Language: English/);
  await h.command("workspace-history", "language zh");
  assert.match(logs(h), /语言已切换为中文/);
});
