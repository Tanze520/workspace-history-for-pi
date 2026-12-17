import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { makeRepoWorkspace, write } from "./helpers/fixture.ts";
import { Harness, createHarness, type Harness as H } from "./helpers/harness.ts";
import { canonicalLang, detectLang, setLang, STRINGS, STRINGS_HANT, t } from "../src/i18n.ts";
import { displayWidth, truncateWidth, wrapPlain } from "../src/util.ts";
import { undoLabels } from "../src/ui.ts";

const logs = (h: H) => h.log.map((l) => l.message).join("\n");

test("t() 随语言切换；插值在三种语言下都生效", () => {
  setLang("zh");
  assert.equal(t("undo.cancel"), "取消");
  assert.equal(t("summary.restored", { n: 3 }), "3 个文件恢复");
  setLang("zh-Hant");
  assert.equal(t("undo.cancel"), "取消");
  assert.equal(t("summary.restored", { n: 3 }), "3 個檔案還原");
  assert.equal(undoLabels().filesConvGit, "檔案 + 對話 + 回退 git 狀態");
  setLang("en");
  assert.equal(t("undo.cancel"), "Cancel");
  assert.equal(t("summary.restored", { n: 3 }), "3 restored");
  assert.equal(undoLabels().filesConvGit, "Files + conversation + git state");
  setLang("zh");
});

test("detectLang：zh_TW / zh_HK / zh-Hant → 繁体，其它 zh → 简体，其它 → en，缺失 → en", () => {
  assert.equal(detectLang({ LANG: "zh_CN.UTF-8" }), "zh");
  assert.equal(detectLang({ LANG: "zh-CN" }), "zh");
  assert.equal(detectLang({ LANG: "zh" }), "zh");
  assert.equal(detectLang({ LANG: "zh_TW.UTF-8" }), "zh-Hant");
  assert.equal(detectLang({ LANG: "zh_HK" }), "zh-Hant");
  assert.equal(detectLang({ LANG: "zh-MO" }), "zh-Hant");
  assert.equal(detectLang({ LANG: "zh_Hant" }), "zh-Hant");
  assert.equal(detectLang({ LC_MESSAGES: "zh_TW.UTF-8", LANG: "C" }), "zh-Hant");
  assert.equal(detectLang({ LC_ALL: "C", LANG: "zh_CN.UTF-8" }), "en");
  assert.equal(detectLang({ LANG: "en_US.UTF-8" }), "en");
  assert.equal(detectLang({ LANG: "C" }), "en");
  assert.equal(detectLang({}), "en", "没有区域变量时默认英文");
});

test("canonicalLang：常用区域写法规范化；非法值不是语言", () => {
  assert.equal(canonicalLang("zh"), "zh");
  assert.equal(canonicalLang("zh-CN"), "zh");
  assert.equal(canonicalLang("zh-Hans"), "zh");
  assert.equal(canonicalLang("zh-TW"), "zh-Hant");
  assert.equal(canonicalLang("zh_HK"), "zh-Hant");
  assert.equal(canonicalLang("zh-Hant"), "zh-Hant");
  assert.equal(canonicalLang("Hant"), "zh-Hant");
  assert.equal(canonicalLang("EN"), "en");
  assert.equal(canonicalLang("fr"), undefined);
  assert.equal(canonicalLang(undefined), undefined);
});

test("繁体文案表：每个键都有、占位符与简体一致、没有漏翻的简体字", () => {
  const keys = Object.keys(STRINGS);
  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(",");
  // These characters have distinct Traditional forms. Flag any Simplified forms left in the translation.
  const simplifiedOnly = "设软体数据扩时间关开对记录这个们来说为从会过还进运门问题图国变实现务删隐认误报码页节钩缩词预览键终镜应该让将单维确复边与后么仅记触发现场载参续旧执链签弹";
  for (const key of keys) {
    assert.ok(STRINGS_HANT[key as keyof typeof STRINGS], `${key} 缺少繁体文案`);
    assert.equal(placeholders(STRINGS_HANT[key as keyof typeof STRINGS]), placeholders(STRINGS[key as keyof typeof STRINGS][0]), `${key} 占位符不一致`);
    const leftover = [...STRINGS_HANT[key as keyof typeof STRINGS]].filter((ch) => simplifiedOnly.includes(ch));
    assert.deepEqual(leftover, [], `${key} 仍含简体字`);
  }
});

test("显示宽度：CJK 记 2 列，折行/截断按显示宽度", () => {
  assert.equal(displayWidth("abc"), 3);
  assert.equal(displayWidth("中文"), 4);
  assert.equal(displayWidth("a中"), 3);
  assert.deepEqual(wrapPlain("中文字符abc", 6), ["中文字", "符abc"]);
  assert.equal(truncateWidth("中文中文中文", 7), "中文中…"); // Six columns of text plus the ellipsis.
  assert.equal(truncateWidth("abcdefg", 7), "abcdef…");
});

async function settled(h: H, condition: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 200 && !(await condition()); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(await condition(), "settings change was not saved");
}

/** Move past recording and both mode rows, then advance one language. */
function toggleLanguage(page: { input(data: string): void }): void {
  for (let i = 0; i < 3; i++) page.input("\x1b[B");
  page.input("\r");
}

test("设置页切换语言：简体 → 繁体 → 英文，立即生效并写入项目 config.json；重启后保持", async () => {
  const ws = await makeRepoWorkspace();
  const core = path.join(ws.root, "app/core");
  const h = await createHarness({ cwd: ws.root, hasUI: true });
  await h.runTurn("edit", () => write(core, "main.c", "changed\n"));
  const page = h.mountCustom();
  await h.command("workspace-history", "settings");
  const readConfig = async (x: H): Promise<Record<string, unknown>> => await fs.readFile(x.state()!.storage!.configPath, "utf8").then((text) => JSON.parse(text) as Record<string, unknown>, (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return {}; throw error; });

  toggleLanguage(page);
  await settled(h, async () => (await readConfig(h)).language === "zh-Hant" && /Workspace history 設定/.test(page.text()));
  assert.match(page.text(), /繁體中文/);
  assert.match(page.text(), /開關/);
  await h.command("workspace-history", "status");
  assert.match(logs(h), /Workspace history：開啟/);
  assert.match(logs(h), /語言：繁體中文/);
  await h.command("undo", "--files-only");
  assert.match(logs(h), /已還原檔案：1 個檔案還原/);

  page.input("\r"); // Focus stays on the language row. Advance from Traditional Chinese to English.
  await settled(h, async () => (await readConfig(h)).language === "en" && /English/.test(page.text()));
  assert.match(page.text(), /Workspace history settings/);
  await h.command("workspace-history", "status");
  assert.match(logs(h), /Language: English/);

  // Reopen the same session to verify that English persists, then cycle back to Simplified Chinese.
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
  assert.match(page2.text(), /简体中文/);
  await h2.command("workspace-history", "status");
  assert.match(logs(h2), /语言：简体中文/);
  await fs.rm(ws.root, { recursive: true, force: true });
});

test("settings.json 的 language 接受 zh-TW 这类写法并规范为 zh-Hant；已移除的 lang 指令给出用法", async () => {
  const ws = await makeRepoWorkspace();
  await write(ws.root, ".pi/settings.json", JSON.stringify({ workspaceHistoryForPi: { language: "zh-TW" } }));
  const h = await createHarness({ cwd: ws.root });
  await h.command("workspace-history", "lang fr");
  assert.match(logs(h), /用法：\/workspace-history settings\|status\|recover（復原、重做、看差異直接用 \/undo \/redo \/diff）/);
  await h.command("workspace-history", "language zh");
  assert.match(logs(h), /用法：\/workspace-history settings\|status\|recover（復原、重做、看差異直接用 \/undo \/redo \/diff）/);
  await h.command("workspace-history", "status");
  assert.match(logs(h), /語言：繁體中文/);
  assert.equal(h.state()!.settings.language, "zh-Hant");
  await fs.rm(ws.root, { recursive: true, force: true });
});
