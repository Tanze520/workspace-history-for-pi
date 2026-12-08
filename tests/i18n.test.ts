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

async function settled(h: H, condition: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200 && !(await condition()); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(await condition(), "settings change was not saved");
}

/** 语言行是第三项：下两次再 Enter。 */
function toggleLanguage(page: { input(data: string): void }): void {
  page.input("\x1b[B"); page.input("\x1b[B"); page.input("\r");
}

test("设置页切换英文：立即生效并写入项目 config.json；重启后保持；再切回中文", async () => {
  const ws = await makeRepoWorkspace();
  const core = path.join(ws.root, "app/core");
  const h = await createHarness({ cwd: ws.root, hasUI: true });
  await h.runTurn("edit", () => write(core, "main.c", "changed\n"));
  const page = h.mountCustom();
  await h.command("workspace-history", "settings");
  toggleLanguage(page);
  const readConfig = async (x: H): Promise<Record<string, unknown>> => await fs.readFile(x.state()!.storage!.configPath, "utf8").then((text) => JSON.parse(text) as Record<string, unknown>, (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return {}; throw error; });
  await settled(h, async () => (await readConfig(h)).language === "en" && /English/.test(page.text()));
  assert.match(page.text(), /Workspace history settings/);
  await h.command("workspace-history", "status");
  assert.match(logs(h), /Workspace history: enabled/);
  assert.match(logs(h), /Language: English/);
  await h.command("undo", "--files-only");
  assert.match(logs(h), /Files restored: 1 restored, 0 created, 0 deleted/);
  // 新会话（同一状态目录）读取 config.json → 英文；页面文案也是英文，再从页面切回中文
  await h.fire("session_shutdown", {});
  const h2 = new Harness({ cwd: ws.root, hasUI: true });
  h2.entries.push(...h.entries);
  h2.leafId = h.leafId;
  await h2.start();
  await h2.command("redo");
  assert.match(logs(h2), /Files redone: 1 restored/);
  const page2 = h2.mountCustom();
  await h2.command("workspace-history", "settings");
  assert.match(page2.text(), /Workspace history settings/);
  toggleLanguage(page2);
  await settled(h2, async () => (await readConfig(h2)).language === "zh" && /Workspace history 设置/.test(page2.text()));
  assert.match(page2.text(), /中文/);
  await h2.command("workspace-history", "status");
  assert.match(logs(h2), /语言：中文/);
  await fs.rm(ws.root, { recursive: true, force: true });
});

test("settings.json 的 language 在没有 config.json 时生效；已移除的 lang 指令给出用法", async () => {
  const ws = await makeRepoWorkspace();
  await write(ws.root, ".pi/settings.json", JSON.stringify({ workspaceHistoryForPi: { language: "en" } }));
  const h = await createHarness({ cwd: ws.root });
  await h.command("workspace-history", "lang fr");
  assert.match(logs(h), /Usage: \/workspace-history settings\|status\|recover \(undo, redo and diff are the \/undo \/redo \/diff commands\)/);
  await h.command("workspace-history", "language zh");
  assert.match(logs(h), /Usage: \/workspace-history settings\|status\|recover \(undo, redo and diff are the \/undo \/redo \/diff commands\)/);
  await h.command("workspace-history", "status");
  assert.match(logs(h), /Language: English/);
  await fs.rm(ws.root, { recursive: true, force: true });
});
