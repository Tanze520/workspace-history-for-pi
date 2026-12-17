import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { getLang, setLang, t } from "../src/i18n.ts";
import { openSettings, type SettingsFileRow, type SettingsModel } from "../src/settings-ui.ts";
import type { CtxLike } from "../src/ui.ts";
import { makePlainGit, read, write } from "./helpers/fixture.ts";
import { Harness, createHarness, type Harness as H, type HarnessOptions } from "./helpers/harness.ts";

const logs = (h: H) => h.log.map((l) => l.message).join("\n");
const config = async (h: H): Promise<Record<string, unknown>> => {
  try { return JSON.parse(await fs.readFile(h.state()!.storage!.configPath, "utf8")) as Record<string, unknown>; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}; throw error; }
};
const until = async (condition: () => boolean | Promise<boolean>, what: string): Promise<void> => {
  for (let i = 0; i < 200 && !(await condition()); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(await condition(), `timed out waiting for ${what}`);
};
/** The page ignores keys while a change is being saved; wait until the row shows the new value before typing again. */
const shows = (page: { text(): string }, expected: RegExp): Promise<void> => until(() => expected.test(page.text()), `page to show ${expected}`);

async function withHarness<T>(opts: Omit<HarnessOptions, "cwd">, fn: (h: H, root: string) => Promise<T>, prepare?: (root: string) => Promise<void>): Promise<T> {
  const { root } = await makePlainGit();
  await prepare?.(root);
  const h = await createHarness({ cwd: root, ...opts });
  assert.ok(h.state()!.ready, h.state()!.reason);
  try { return await fn(h, root); } finally {
    await h.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  }
}

const USAGE = /用法：\/workspace-history settings\|status\|recover（撤销、重做、看差异直接用 \/undo \/redo \/diff/;
const DOWN = "\x1b[B", UP = "\x1b[A", ENTER = "\r", ESC = "\x1b", CLEAR = "\x15";

test("print 模式：settings 只读输出当前设置、配置预览和修改方法（含 config.json 路径）", async () => withHarness({ useCompatibilityDefaults: false }, async (h) => {
  await h.command("workspace-history", "settings");
  const text = logs(h);
  assert.match(text, /当前设置/);
  assert.match(text, /记录：开启/);
  assert.match(text, /当前生效模式：readonly（只读）/);
  assert.match(text, /当前会话模式：readonly（只读）（继承工作区默认）/);
  assert.match(text, /工作区默认模式：readonly（只读）（settings\.json 或默认值）/);
  assert.match(text, /语言：简体中文/);
  assert.match(text, /配置预览（下次 \/reload 生效）：.*treeRestore=false.*maxStateBytes=/);
  assert.match(text, /print 模式只读。修改：.*\/workspace-history settings.*立即生效.*本地 config\.json，下次 \/reload 生效/);
  assert.ok(text.includes(`手动编辑 ${h.state()!.storage!.configPath} 或工作区的 .pi/settings.json`));
}));

test("RPC 模式：settings 用选择对话框逐项设置；切 direct 需确认；default 回落", async () => withHarness({ hasUI: true, mode: "rpc", useCompatibilityDefaults: false }, async (h) => {
  h.choices.push("工作区默认模式", "review（审查后写入）");
  await h.command("workspace-history", "settings");
  assert.equal(h.state()!.settings.mode, "review");
  assert.equal((await config(h)).mode, "review");
  assert.match(logs(h), /已更新：工作区默认模式 = review（审查后写入）/);

  h.choices.push("工作区默认模式", "direct（直接执行）");
  h.confirms.push(false);
  await h.command("workspace-history", "settings");
  assert.equal(h.state()!.settings.mode, "review", "拒绝确认时保持原模式");
  assert.match(logs(h), /已取消，模式保持 review/);

  h.choices.push("工作区默认模式", "direct（直接执行）");
  h.confirms.push(true);
  await h.command("workspace-history", "settings");
  assert.equal(h.state()!.settings.mode, "direct");
  assert.equal((await config(h)).mode, "direct");

  h.choices.push("工作区默认模式", "default（按 settings.json）");
  await h.command("workspace-history", "settings");
  assert.equal((await config(h)).mode, undefined, "default 清除标记");
  assert.equal(h.state()!.settings.mode, "readonly", "回落到默认");

  h.choices.push("语言", "繁體中文");
  await h.command("workspace-history", "settings");
  assert.equal((await config(h)).language, "zh-Hant");
  assert.match(logs(h), /已更新：语言 = 繁體中文/);
  h.choices.push("語言", "English");
  await h.command("workspace-history", "settings");
  assert.equal((await config(h)).language, "en");
  assert.match(logs(h), /Updated: 語言 = English/);

  // Labels follow the new language.
  h.choices.push("Recording", "Off");
  await h.command("workspace-history", "settings");
  assert.equal(h.state()!.enabled, false);
  assert.equal((await config(h)).enabled, false);
  assert.match(logs(h), /Updated: Recording = Off/);

  h.choices.push("Recording");
  await h.command("workspace-history", "settings");
  assert.equal((await config(h)).enabled, false, "只选了设置项就取消，不改");
}));

test("RPC：当前会话只临时覆盖；直接选择和继承 direct 都需确认", async () => withHarness({ hasUI: true, mode: "rpc", useCompatibilityDefaults: false }, async (h) => {
  const change = async (row: string, ...values: string[]) => {
    h.choices.push(row, ...values);
    await h.command("workspace-history", "settings");
    assert.deepEqual(h.choices, []);
  };
  const prompts: string[] = [];
  h.ctx.ui.confirm = async (title, message) => { prompts.push(title + "\n" + message); return h.confirms.shift() ?? false; };
  const session = "当前会话模式", workspace = "工作区默认模式";
  const review = "review（审查后写入）", direct = "direct（直接执行）", inherit = "default（继承工作区默认）";
  const before = await config(h);
  await change(session, review);
  assert.equal(h.state()!.settings.mode, "review");
  assert.deepEqual(await config(h), before);
  assert.match(logs(h), /已更新：当前会话模式 = review（审查后写入）\n当前生效模式：review（审查后写入）/);
  await change(session);
  assert.equal(h.state()!.settings.mode, "review", "取消对话不清除会话覆盖");
  assert.equal(prompts.length, 0);

  h.confirms.push(true);
  await change(workspace, direct);
  const saved = await config(h);
  assert.equal(saved.mode, "direct");
  assert.equal(Object.hasOwn(saved, "sessionMode"), false);
  assert.equal(h.state()!.settings.mode, "review");
  assert.match(logs(h), /已更新：工作区默认模式 = direct（直接执行）\n当前生效模式：review（审查后写入）/);
  assert.match(prompts[0], /工作区默认模式.*direct/);

  for (const value of [direct, inherit]) {
    h.confirms.push(false, true);
    await change(session, value);
    assert.equal(h.state()!.settings.mode, "review");
    assert.deepEqual(h.confirms, [true]);
    assert.match(prompts.at(-1)!, /当前会话模式.*direct/);
    assert.ok(prompts.at(-1)!.includes(value));
    await change(session, value);
    assert.deepEqual(h.confirms, []);
    assert.equal(h.state()!.settings.mode, "direct");
    assert.equal(h.state()!.sessionMode, value === direct ? "direct" : undefined);
    await change(session, review);
    assert.equal(h.state()!.settings.mode, "review");
    assert.deepEqual(await config(h), saved);
  }
  await change(workspace, "default（按 settings.json）");
  assert.equal((await config(h)).mode, undefined);
  assert.equal(h.state()!.settings.mode, "review");
  await change(session, inherit);
  assert.equal(h.state()!.settings.mode, "readonly");
  assert.equal(h.state()!.sessionMode, undefined);
  assert.equal(prompts.length, 5, "非 direct 不弹出确认");
}));

test("TUI 页面：改记录、改模式立即生效并写入 config.json；Esc 关闭", async () => withHarness({ hasUI: true }, async (h) => {
  // Compatibility defaults inject mode=direct the way settings.json would; the flag written here must outrank it.
  const page = h.mountCustom();
  await h.command("workspace-history", "settings");
  assert.match(page.text(), /Workspace history 设置/);
  assert.match(page.text(), /\[开关\]/);
  assert.match(page.text(), /记录/);
  assert.match(page.text(), /开启/);
  assert.match(page.text(), /direct（直接执行）/);
  assert.match(page.text(), /中文/);

  page.input("\r"); // Turn recording off.
  await until(async () => (await config(h)).enabled === false, "enabled flag");
  await shows(page, /记录\s+关闭/);
  assert.equal(h.state()!.enabled, false);
  assert.equal(h.status, "⟲ wh:off");

  page.input("\r"); // Re-enable recording so the next turn can exercise review mode.
  await until(async () => (await config(h)).enabled === true, "enabled flag");
  await shows(page, /记录\s+开启/);

  page.input(DOWN); page.input(DOWN); // Select the workspace default.
  page.input("\r"); // Without a local override, the menu starts on default.
  await shows(page, /选择模式 · 工作区默认模式/);
  await shows(page, /default（按 settings\.json）/);
  page.input("\x1b[A"); page.input("\x1b[A"); // Move up from default through direct to review.
  page.input("\r");
  await until(async () => (await config(h)).mode === "review", "mode flag");
  await shows(page, /→ 工作区默认模式\s+review（审查后写入）/);
  assert.equal(h.state()!.settings.mode, "review", "同一会话内按新模式执行，未被「权限范围已变更」拦下");

  // Files-only undo in the same session follows the new mode.
  await h.runTurn("edit", () => write(h.opts.cwd, "a.c", "agent\n"));
  await h.command("undo", "--files-only");
  assert.match(logs(h), /review 模式先运行 --dry-run/);

  page.input("\x1b");
  assert.equal(page.closed(), 1);
}));

test("TUI 页面：选 direct 要再按一次 Enter；移开即撤销待确认；Tab 切到可滚动的本地配置", async () => withHarness({ hasUI: true, useCompatibilityDefaults: false }, async (h) => {
  const page = h.mountCustom();
  await h.command("workspace-history", "settings");
  page.input(DOWN); page.input(DOWN); // Select the workspace default.
  page.input("\r"); // No local override: start on default.
  assert.match(page.text(), /→ default（按 settings\.json）/);
  page.input("\x1b[A"); // Move up one row to direct.
  page.input("\r"); // The first Enter requests confirmation without saving.
  assert.match(page.text(), /再按 Enter 确认/);
  assert.equal(h.state()!.settings.mode, "readonly");
  assert.equal((await config(h)).mode, undefined);
  page.input("\x1b[A"); // Leaving the row cancels the pending confirmation.
  assert.doesNotMatch(page.text(), /再按 Enter 确认/);
  page.input("\x1b[B"); page.input("\r"); // Return to direct and request confirmation again.
  assert.match(page.text(), /再按 Enter 确认/);
  page.input("\r"); // The second Enter saves direct mode.
  await until(async () => (await config(h)).mode === "direct", "mode flag");
  await shows(page, /→ 工作区默认模式\s+direct（直接执行）/);
  assert.equal(h.state()!.settings.mode, "direct");
  assert.doesNotMatch(page.text(), /选择模式/, "菜单关闭");

  page.input("\x1b[Z"); // Shift+Tab wraps to the local settings page.
  assert.match(page.text(), /\[本地配置\]/);
  assert.match(page.text(), /→ treeRestore\s+false.*gitActions.*untrackedFiles.*log/s);
  assert.match(page.text(), /treeRestore: \/tree 文件联动/);
  assert.match(page.text(), /写入本地 config\.json.*下次 \/reload 生效/);
  page.input("\x1b[B"); page.input("\x1b[B");
  assert.match(page.text(), /untrackedFiles: .*agent/);
  page.input("\x1b[B"); page.input("\r"); page.input("\x1b[B"); page.input("\r");
  await shows(page, /已保存到本地 config\.json/);
  assert.match(page.text(), /→ \* log\s+true/);
  assert.equal(h.state()!.settings.log, false, "重新读取的是保存预览，当前会话仍用旧值");
  page.input("r");
  await shows(page, /→ log\s+false/);
  for (let i = 0; i < 4; i++) page.input("\x1b[A");
  assert.match(page.text(), /→ maxStateBytes/);
  page.input("\t");
  assert.match(page.text(), /\[开关\]/);
  page.input("q");
  assert.equal(page.closed(), 1);
}));

test("TUI：会话菜单独立选中和确认，修改工作区默认不覆盖临时模式", async () => withHarness({ hasUI: true, useCompatibilityDefaults: false }, async (h) => {
  const page = h.mountCustom();
  const before = await config(h);
  await h.command("workspace-history", "settings");
  page.input(DOWN);
  assert.match(page.text(), /→ 当前会话模式\s+readonly（只读） · 继承工作区默认/);
  assert.match(page.text(), /来源：继承工作区默认/);
  page.input(" ");
  assert.match(page.text(), /选择模式 · 当前会话模式/);
  assert.match(page.text(), /→ default（继承工作区默认）\s+readonly/);
  assert.doesNotMatch(page.text(), /default（按 settings\.json）/);
  page.input(UP); page.input(ENTER);
  assert.match(page.text(), /再按 Enter 确认/);
  assert.equal(h.state()!.settings.mode, "readonly");
  page.input(UP);
  assert.doesNotMatch(page.text(), /再按 Enter 确认/);
  page.input(DOWN); page.input(ENTER); page.input(ENTER);
  page.input(DOWN); page.input(ESC); // Ignore input while the model saves and refreshes.
  assert.equal(page.closed(), 0);
  await shows(page, /→ 当前会话模式\s+direct（直接执行） · 仅本会话/);
  assert.equal(h.state()!.settings.mode, "direct");
  assert.match(page.text(), /工作区默认模式\s+readonly（只读）/);
  assert.deepEqual(await config(h), before);

  page.input(ENTER);
  assert.match(page.text(), /→ direct（直接执行）/);
  page.input(UP); page.input(ENTER);
  await shows(page, /→ 当前会话模式\s+review（审查后写入） · 仅本会话/);
  page.input(DOWN); page.input(ENTER);
  assert.match(page.text(), /→ default（按 settings\.json）/);
  page.input(UP); page.input(ENTER);
  assert.match(page.text(), /再按 Enter 确认/);
  assert.deepEqual(await config(h), before);
  page.input(ENTER);
  await shows(page, /→ 工作区默认模式\s+direct（直接执行）/);
  const saved = await config(h);
  assert.equal(saved.mode, "direct");
  assert.equal(Object.hasOwn(saved, "sessionMode"), false);
  assert.match(page.text(), /当前生效模式：review（审查后写入）/);
  assert.match(page.text(), /当前会话模式\s+review（审查后写入） · 仅本会话/);
  page.input(ENTER);
  assert.match(page.text(), /→ direct（直接执行）/);
  page.input(ESC); page.input(UP);

  for (const answer of [ESC, ENTER]) {
    page.input(ENTER);
    assert.match(page.text(), /→ review（审查后写入）/);
    page.input(DOWN); page.input(DOWN);
    assert.match(page.text(), /→ default（继承工作区默认）\s+direct/);
    page.input(ENTER);
    assert.match(page.text(), /再按 Enter 确认/);
    assert.equal(h.state()!.settings.mode, "review");
    page.input(answer);
  }
  await shows(page, /→ 当前会话模式\s+direct（直接执行） · 继承工作区默认/);
  assert.equal(h.state()!.settings.mode, "direct");
  assert.equal(h.state()!.sessionMode, undefined);
  assert.deepEqual(await config(h), saved);
  page.input("q");
  assert.equal(page.closed(), 1);
}));

test("TUI 页面：语言按 简体 → 繁体 → 英文 循环，页面文案随之切换；记录仍在", async () => withHarness({ hasUI: true, useCompatibilityDefaults: false }, async (h) => {
  const page = h.mountCustom();
  await h.command("workspace-history", "settings");
  page.input(DOWN); page.input(DOWN); page.input(DOWN); // Select the language row.
  page.input(" "); // Space also advances from Simplified to Traditional Chinese.
  await shows(page, /Workspace history 設定/);
  assert.equal((await config(h)).language, "zh-Hant");
  assert.match(page.text(), /繁體中文/);
  assert.match(page.text(), /開關/);
  page.input("\r"); // Advance from Traditional Chinese to English.
  await shows(page, /Workspace history settings/);
  assert.equal((await config(h)).language, "en");
  assert.match(page.text(), /English/);
  assert.match(page.text(), /Switches/);
  assert.match(page.text(), /Session mode\s+readonly \(view only\)/);
  assert.match(page.text(), /Workspace default\s+readonly \(view only\)/);
}));

/** The real pi-tui component and RPC flow, with no storage or session needed. */
function localSettings(mode: "tui" | "rpc", rows: SettingsFileRow[]) {
  const h = new Harness({ cwd: process.cwd(), mode, hasUI: true });
  const ctx: CtxLike = h.ctx;
  const writes: [string, string | undefined][] = [];
  const flags = new Map<string, string>();
  let views = 0;
  const model: SettingsModel = {
    async view() {
      views++;
      return {
        configPath: "local/config.json", mode: "readonly", modeFromFlag: false,
        enabled: true, enabledFromFlag: false, language: getLang(), languageFromFlag: false,
        file: rows.map((row) => {
          const value = flags.get(row.key);
          return value === undefined ? row : { ...row, value, raw: value, fromFlag: true };
        }),
      };
    },
    async setFile(key, value) {
      writes.push([key, value]);
      if (value === "bad") throw new Error("invalid value");
      if (value === undefined) flags.delete(key); else flags.set(key, value);
    },
    async setEnabled() { assert.fail(); }, async setMode() { assert.fail(); }, async setLanguage() { assert.fail(); },
  };
  return { h, ctx, model, writes, views: () => views, open: () => openSettings(ctx, model) };
}

const tree: SettingsFileRow = { key: "treeRestore", value: "false", gloss: "/tree", options: ["false", "true"], risky: true };
const bytes: SettingsFileRow = { key: "maxFileBytes", value: "1 KiB", raw: "1024", gloss: "bytes" };
const files: SettingsFileRow = { key: "rootFiles", value: "none", raw: "[]", gloss: "paths", risky: true };

test("RPC：兼容旧模型，按弹出时的继承值提交；print 分列生效、临时和共享模式", async () => {
  const { h, ctx, model, open, writes } = localSettings("rpc", []);
  const view = await model.view();
  view.mode = "review";
  view.modeFromFlag = true;
  view.workspaceMode = "readonly";
  model.view = async () => view;
  const menus: string[][] = [];
  ctx.ui.select = async (_title, options) => {
    menus.push(options);
    if (options.includes("default（继承工作区默认）")) view.defaultMode = "direct";
    if (options.includes("default（按 settings.json）")) view.workspaceMode = "direct";
    return h.choices.shift();
  };
  await open();
  assert.deepEqual(menus[0], ["记录", "工作区默认模式", "语言"]);

  const calls: [string, ...Parameters<SettingsModel["setMode"]>][] = [];
  model.setSessionMode = async (...args) => { calls.push(["session", ...args]); };
  model.setMode = async (...args) => { calls.push(["workspace", ...args]); };
  h.choices.push("当前会话模式", "default（继承工作区默认）");
  await open();
  assert.deepEqual(menus[1], ["记录", "当前会话模式", "工作区默认模式", "语言"]);
  assert.deepEqual(menus[2], ["readonly（只读）", "review（审查后写入）", "direct（直接执行）", "default（继承工作区默认）"]);
  h.choices.push("工作区默认模式", "default（按 settings.json）");
  await open();
  h.choices.push("当前会话模式", "default（继承工作区默认）");
  h.confirms.push(true);
  await open();
  assert.deepEqual(calls, [
    ["session", undefined, false, "review"],
    ["workspace", undefined, false, "readonly"],
    ["session", undefined, true, "direct"],
  ]);
  assert.deepEqual(writes, []);

  view.sessionMode = "review";
  await openSettings({ ...ctx, mode: "print" }, model);
  const summary = h.log.at(-1)!.message;
  assert.match(summary, /当前生效模式：review（审查后写入）/);
  assert.match(summary, /当前会话模式：review（审查后写入）（仅本会话）/);
  assert.match(summary, /工作区默认模式：direct（直接执行）（config\.json/);
});

test("本地配置 TUI：布尔值、枚举、取消及敏感项写入和重置都在原弹层内确认", async () => {
  const { h, ctx, open, writes, views } = localSettings("tui", [tree, { key: "untrackedFiles", value: "no", gloss: "files", options: ["no", "agent", "normal", "all"] }]);
  const page = h.mountCustom();
  await open();
  const overlay = page.component();
  let dialogs = 0;
  ctx.ui.confirm = async () => { dialogs++; return true; };
  ctx.ui.select = ctx.ui.input = async () => { dialogs++; return undefined; };
  page.input("\t"); page.input(ENTER);
  assert.match(page.text(), /→ false/);
  page.input(DOWN); page.input(ESC);
  assert.match(page.text(), /→ treeRestore/);
  page.input(ENTER); page.input(DOWN); page.input(ENTER);
  assert.match(page.text(), /警告.*treeRestore → true.*再按 Enter 确认/s);
  assert.match(page.text(22), /警告.*true.*Esc/s);
  page.input(ESC);
  assert.deepEqual(writes, []);
  page.input(ENTER); page.input(DOWN); page.input(ENTER); page.input(ENTER);
  await shows(page, /→ \* treeRestore\s+true/);
  assert.equal(views(), 2);
  page.input("r");
  assert.match(page.text(), /treeRestore → 恢复工作区值/);
  page.input(ESC);
  assert.equal(writes.length, 1);
  page.input("r"); page.input(ENTER);
  await shows(page, /→ treeRestore\s+false/);
  page.input(DOWN); page.input(ENTER); page.input(DOWN); page.input(ENTER);
  await shows(page, /→ \* untrackedFiles\s+agent/);
  assert.deepEqual(writes, [["treeRestore", "true"], ["treeRestore", undefined], ["untrackedFiles", "agent"]]);
  assert.equal(dialogs, 0);
  assert.equal(page.component(), overlay);
  assert.equal(page.closed(), 0);
});

test("本地配置 TUI：窄屏长列表、数字原值、失败保留草稿、JSON 输入与取消", async () => {
  const filler = Array.from({ length: 45 }, (_, i) => ({ key: `row${i}`, value: "中文".repeat(100), gloss: "說明" }));
  const { h, open, writes, views } = localSettings("tui", [...filler, bytes, files]);
  setLang("zh-Hant");
  const page = h.mountCustom();
  await open();
  page.input("\t");
  const narrow = page.text(32).split("\n");
  assert.ok(narrow.length <= 24 && narrow.every((line) => visibleWidth(line) <= 32));
  assert.match(narrow.join("\n"), /本機設定.*\/reload/s);
  page.input("\x1b[6~"); // PageDown
  assert.doesNotMatch(page.text(32), /→ row0\s/);
  page.input("\x1b[5~"); // PageUp
  page.input(UP); page.input(UP); page.input(ENTER);
  assert.match(page.text(32), /1024/);
  page.input(CLEAR); page.input("bad"); page.input(ENTER);
  await shows(page, /invalid value/);
  assert.match(page.text(32), /bad/);
  page.input(CLEAR); page.input("2048"); page.input(ENTER);
  await shows(page, /→ \* maxFileBytes\s+2048/);
  assert.equal(views(), 2, "失败不覆盖预览，成功后重读");
  page.input(DOWN); page.input(ENTER);
  assert.match(page.text(), /\[\]/);
  page.input("q"); page.input(ESC);
  assert.equal(page.closed(), 0);
  assert.equal(writes.length, 2);
  page.input(ENTER); page.input(CLEAR);
  page.input('\x1b[200~["目錄 a"]\x1b[201~');
  page.input("\x1b[D"); page.input("\x1b[D"); page.input("q"); page.input(ENTER);
  assert.match(page.text(), /警告.*rootFiles → \["目錄 aq"\].*再按 Enter 確認/s);
  page.input(ENTER);
  await shows(page, /已儲存到本機 config\.json/);
  assert.deepEqual(writes, [["maxFileBytes", "bad"], ["maxFileBytes", "2048"], ["rootFiles", '["目錄 aq"]']]);
});

test("本地配置 RPC：选择和确认可取消；敏感项确认后重读，显式重置才清除标记", async () => {
  const { h, ctx, open, writes, views } = localSettings("rpc", [tree]);
  setLang("en");
  const prompts: string[] = [];
  ctx.ui.confirm = async (title, message) => { prompts.push(`${title}: ${message}`); return h.confirms.shift() ?? false; };
  h.choices.push(tree.key);
  await open();
  h.choices.push(tree.key, "unknown");
  await open();
  h.choices.push(tree.key, "true"); h.confirms.push(false);
  await open();
  assert.deepEqual(writes, []);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Warning.*treeRestore → true.*config\.json.*\/reload/s);
  h.choices.push(tree.key, "true"); h.confirms.push(true);
  await open();
  assert.equal(views(), 5);
  assert.match(logs(h), /treeRestore = true.*Saved to local config\.json.*\/reload/);
  h.choices.push(tree.key, t("settings.file.reset")); h.confirms.push(false);
  await open();
  assert.equal(writes.length, 1);
  h.choices.push(tree.key, t("settings.file.reset")); h.confirms.push(true);
  await open();
  assert.deepEqual(writes, [[tree.key, "true"], [tree.key, undefined]]);
  assert.match(logs(h), /treeRestore = false/);
});

test("本地配置 RPC：数字和 JSON 从输入框提交，支持取消、失败重试和无输入接口的客户端", async () => {
  const { h, ctx, open, writes } = localSettings("rpc", [bytes, files]);
  const placeholders: (string | undefined)[] = [];
  const input = [undefined, "bad", "4096", undefined, '["a b"]'];
  ctx.ui.input = async (_title, placeholder) => { placeholders.push(placeholder); return input.shift(); };
  h.choices.push(bytes.key);
  await open();
  assert.deepEqual(writes, []);
  h.choices.push(bytes.key);
  await open();
  assert.match(logs(h), /invalid value.*maxFileBytes = 4096/s);
  h.choices.push(bytes.key, t("settings.file.edit"));
  await open();
  assert.equal(writes.length, 2, "取消输入不能清除已有标记");
  h.choices.push(bytes.key, t("settings.file.reset"));
  await open();
  h.choices.push(files.key); h.confirms.push(true);
  await open();
  assert.deepEqual(placeholders, ["1024", "1024", "1024", "4096", "[]"]);
  ctx.ui.input = undefined;
  h.choices.push(bytes.key);
  await open();
  assert.match(logs(h), /客户端不支持输入/);
  assert.deepEqual(writes, [[bytes.key, "bad"], [bytes.key, "4096"], [bytes.key, undefined], [files.key, '["a b"]']]);
});

test("设置页关闭记录：停止记录、/undo 禁用、/diff 仍可看；重新开启后恢复", async () => withHarness({ hasUI: true }, async (h, root) => {
  await h.runTurn("edit", () => write(root, "a.c", "changed\n"));
  const page = h.mountCustom();
  await h.command("workspace-history", "settings");
  page.input("\r"); // Disable recording without deleting history.
  await until(async () => (await config(h)).enabled === false, "enabled flag");
  await shows(page, /记录\s+关闭/);
  assert.equal(h.status, "⟲ wh:off");
  await h.runTurn("second", () => write(root, "a.c", "changed2\n"));
  assert.equal(h.state()!.turns.length, 1, "off 后不记录");
  await h.command("undo");
  assert.match(logs(h), /已关闭/);
  assert.equal(await read(root, "a.c"), "changed2\n");
  await h.command("diff");
  assert.match(logs(h), /第 1 轮：edit/);
  await h.command("workspace-history", "status");
  assert.match(logs(h), /Workspace history：关闭（本项目）/);
  assert.match(logs(h), new RegExp(`存储：${h.state()!.storage!.stateDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  await h.command("workspace-history", "settings");
  page.input("\r"); // Resume recording in the same session.
  await until(async () => (await config(h)).enabled === true, "enabled flag");
  await shows(page, /记录\s+开启/);
  assert.equal(h.state()!.enabled, true);
  await h.runTurn("third", () => write(root, "a.c", "changed3\n"));
  assert.equal(h.state()!.turns.length, 2);
}));

test("标记优先级与多会话：切到 review 后未重载的旧会话被拒绝写入，新会话读到标记；default 回落到 settings.json", async () => {
  const { root } = await makePlainGit();
  await write(root, ".pi/settings.json", JSON.stringify({ workspaceHistoryForPi: { mode: "review" } }));
  const stale = new Harness({ cwd: root, sessionId: "stale" });
  await stale.start();
  assert.equal(stale.state()!.settings.mode, "direct");
  const h = await createHarness({ cwd: root, useCompatibilityDefaults: false, hasUI: true });
  assert.ok(h.state()!.ready, h.state()!.reason);
  try {
    assert.equal(h.state()!.settings.mode, "review", "初始来自 settings.json");
    const page = h.mountCustom();
    await h.command("workspace-history", "settings");
    page.input(DOWN); page.input(DOWN); page.input(ENTER); // No override: the menu opens on default.
    page.input("\x1b[A"); page.input("\x1b[A"); page.input("\x1b[A"); page.input("\r"); // Move up to readonly.
    await until(async () => (await config(h)).mode === "readonly", "mode flag");
    await shows(page, /→ 工作区默认模式\s+readonly（只读）/);
    assert.equal(h.state()!.settings.mode, "readonly");

    // A session that started on another mode is refused writes until it reloads.
    await stale.command("workspace-history", "recover");
    assert.match(logs(stale), /权限范围已变更/);

    // A session started afterwards reads the flag.
    const fresh = new Harness({ cwd: root, sessionId: "fresh", useCompatibilityDefaults: false });
    await fresh.start();
    try { assert.equal(fresh.state()!.settings.mode, "readonly"); } finally { await fresh.fire("session_shutdown", {}); }

    // default clears the flag and falls back to settings.json.
    await h.command("workspace-history", "settings");
    page.input(DOWN); page.input(DOWN); page.input(ENTER); // The saved override selects readonly on entry.
    page.input("\x1b[B"); page.input("\x1b[B"); page.input("\x1b[B"); page.input("\r"); // Clear the override.
    await until(async () => (await config(h)).mode === undefined, "flag cleared");
    await shows(page, /→ 工作区默认模式\s+review（审查后写入）/);
    assert.equal(h.state()!.settings.mode, "review", "回落到 settings.json");
  } finally {
    await stale.fire("session_shutdown", {});
    await h.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("TUI: default resolving to direct requires confirmation; cancellation leaves readonly active", async () =>
  withHarness({ hasUI: true, useCompatibilityDefaults: false }, async (h, root) => {
    await write(root, ".pi/settings.json", JSON.stringify({ workspaceHistoryForPi: { mode: "direct" } }));
    const page = h.mountCustom();
    await h.command("workspace-history", "settings");
    page.input(DOWN); page.input(DOWN); page.input(ENTER); page.input(ENTER);
    assert.match(page.text(), /再按 Enter 确认/);
    assert.equal(h.state()!.settings.mode, "readonly");
    page.input(ESC);
    assert.equal(h.state()!.settings.mode, "readonly");
    page.input(ENTER); page.input(ENTER); page.input(ENTER);
    await until(() => h.state()!.settings.mode === "direct", "confirmed direct via default");
    assert.equal((await config(h)).mode, undefined);
  }));

test("RPC: clearing readonly over a direct default requires approval, even in a stale session", async () =>
  withHarness({ mode: "rpc", hasUI: true, useCompatibilityDefaults: false }, async (h, root) => {
    const other = await createHarness({ cwd: root, sessionId: "other", mode: "rpc", hasUI: true, useCompatibilityDefaults: false });
    try {
      other.choices.push("工作区默认模式", "readonly（只读）");
      await other.command("workspace-history", "settings");
      assert.equal((await config(h)).mode, "readonly");
      for (const target of ["default（按 settings.json）", "direct（直接执行）"]) {
        h.confirms.push(false);
        h.choices.push("工作区默认模式", target);
        await h.command("workspace-history", "settings");
        assert.equal((await config(h)).mode, "readonly");
        assert.equal(h.confirms.length, 0);
      }
    } finally { await other.fire("session_shutdown", {}); }
  }, async root => write(root, ".pi/settings.json", JSON.stringify({ workspaceHistoryForPi: { mode: "direct" } }))));

test("RPC: a changed default between selection and save fails closed", async () =>
  withHarness({ mode: "rpc", hasUI: true, useCompatibilityDefaults: false }, async (h, root) => {
    h.ctx.ui.select = async (_title, options) => {
      if (options.includes("工作区默认模式")) return "工作区默认模式";
      await write(root, ".pi/settings.json", JSON.stringify({ workspaceHistoryForPi: { mode: "direct" } }));
      return "default（按 settings.json）";
    };
    await h.command("workspace-history", "settings");
    assert.equal(h.state()!.settings.mode, "readonly");
    assert.match(logs(h), /权限范围已变更/);
  }));

test("改为 readonly 后当前会话立即停止写入，/diff 仍可用", async () => withHarness({ hasUI: true }, async (h, root) => {
  await h.runTurn("edit", () => write(root, "a.c", "agent\n"));
  const page = h.mountCustom();
  await h.command("workspace-history", "settings");
  page.input(DOWN); page.input(DOWN); page.input(ENTER); // Open the mode menu on default.
  page.input("\x1b[A"); page.input("\x1b[A"); page.input("\x1b[A"); page.input("\r"); // Apply readonly.
  await until(async () => (await config(h)).mode === "readonly", "mode flag");
  await shows(page, /→ 工作区默认模式\s+readonly（只读）/);
  assert.equal(h.status, "⟲ wh:readonly · 1 ↷0");
  await h.command("undo", "--files-only");
  assert.match(logs(h), /readonly 模式只允许记录、diff 和 dry-run/);
  assert.equal(await read(root, "a.c"), "agent\n");
  await h.command("diff");
  assert.match(logs(h), /第 1 轮：edit/);
}));

test("已移除的 on/off/lang/mode 子命令给出用法，不再改任何设置", async () => withHarness({ useCompatibilityDefaults: false }, async (h) => {
  for (const args of ["on", "off", "lang en", "language zh", "mode review", "mode", "undo", "redo --files-only", "diff 2"]) {
    await h.command("workspace-history", args);
    assert.match(logs(h).split("\n").at(-1)!, USAGE, args);
  }
  assert.equal((await config(h)).enabled, undefined);
  assert.equal((await config(h)).language, undefined);
  assert.equal((await config(h)).mode, undefined);
  assert.equal(h.state()!.enabled, true);
  assert.equal(h.state()!.settings.mode, "readonly");
}));
