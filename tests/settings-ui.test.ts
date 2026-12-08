import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { test } from "node:test";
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

test("print 模式：settings 打印当前设置、只读设置和修改方法（含 config.json 路径）", async () => withHarness({ useCompatibilityDefaults: false }, async (h) => {
  await h.command("workspace-history", "settings");
  const text = logs(h);
  assert.match(text, /当前设置/);
  assert.match(text, /记录：开启/);
  assert.match(text, /模式：readonly（只读）/);
  assert.match(text, /语言：简体中文/);
  assert.match(text, /settings\.json（只读）：.*treeRestore=false.*maxStateBytes=/);
  assert.match(text, new RegExp(`修改：.*\\/workspace-history settings；print 模式下只能手动编辑 ${h.state()!.storage!.configPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}（enabled / language / mode）`));
}));

test("RPC 模式：settings 用选择对话框逐项设置；切 direct 需确认；default 回落", async () => withHarness({ hasUI: true, mode: "rpc", useCompatibilityDefaults: false }, async (h) => {
  h.choices.push("模式", "review（审查后写入）");
  await h.command("workspace-history", "settings");
  assert.equal(h.state()!.settings.mode, "review");
  assert.equal((await config(h)).mode, "review");
  assert.match(logs(h), /已更新：模式 = review（审查后写入）/);

  h.choices.push("模式", "direct（直接执行）");
  h.confirms.push(false);
  await h.command("workspace-history", "settings");
  assert.equal(h.state()!.settings.mode, "review", "拒绝确认时保持原模式");
  assert.match(logs(h), /已取消，模式保持 review/);

  h.choices.push("模式", "direct（直接执行）");
  h.confirms.push(true);
  await h.command("workspace-history", "settings");
  assert.equal(h.state()!.settings.mode, "direct");
  assert.equal((await config(h)).mode, "direct");

  h.choices.push("模式", "default（按 settings.json）");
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

  page.input("\r"); // 记录：开启 → 关闭
  await until(async () => (await config(h)).enabled === false, "enabled flag");
  await shows(page, /记录\s+关闭/);
  assert.equal(h.state()!.enabled, false);
  assert.equal(h.status, "⟲ wh:off");

  page.input("\r"); // 再按一次：重新开启，后面还要记录一轮来验证 review 的两步要求
  await until(async () => (await config(h)).enabled === true, "enabled flag");
  await shows(page, /记录\s+开启/);

  page.input("\x1b[B"); // 移到 模式
  page.input("\r"); // 打开模式菜单：值不来自标记，所以 default 被选中
  await shows(page, /选择模式/);
  await shows(page, /default（按 settings\.json）/);
  page.input("\x1b[A"); page.input("\x1b[A"); // default → direct → review
  page.input("\r");
  await until(async () => (await config(h)).mode === "review", "mode flag");
  await shows(page, /→ 模式\s+review（审查后写入）/);
  assert.equal(h.state()!.settings.mode, "review", "同一会话内按新模式执行，未被「权限范围已变更」拦下");

  // Files-only undo in the same session follows the new mode.
  await h.runTurn("edit", () => write(h.opts.cwd, "a.c", "agent\n"));
  await h.command("undo", "--files-only");
  assert.match(logs(h), /review 模式先运行 --dry-run/);

  page.input("\x1b");
  assert.equal(page.closed(), 1);
}));

test("TUI 页面：选 direct 要再按一次 Enter；移开即撤销待确认；Tab 切到只读页签", async () => withHarness({ hasUI: true, useCompatibilityDefaults: false }, async (h) => {
  const page = h.mountCustom();
  await h.command("workspace-history", "settings");
  page.input("\x1b[B"); // 模式
  page.input("\r"); // 菜单：当前值不来自标记，所以 default 被选中
  assert.match(page.text(), /→ default（按 settings\.json）/);
  page.input("\x1b[A"); // direct（列表最后一项之上）
  page.input("\r"); // 第一次：只提示
  assert.match(page.text(), /再按 Enter 确认/);
  assert.equal(h.state()!.settings.mode, "readonly");
  assert.equal((await config(h)).mode, undefined);
  page.input("\x1b[A"); // 移开 → 撤销待确认
  assert.doesNotMatch(page.text(), /再按 Enter 确认/);
  page.input("\x1b[B"); page.input("\r"); // 重新进入确认
  assert.match(page.text(), /再按 Enter 确认/);
  page.input("\r"); // 第二次：生效
  await until(async () => (await config(h)).mode === "direct", "mode flag");
  await shows(page, /→ 模式\s+direct（直接执行）/);
  assert.equal(h.state()!.settings.mode, "direct");
  assert.doesNotMatch(page.text(), /选择模式/, "菜单关闭");

  page.input("\x1b[Z"); // Shift+Tab → 只读页签
  assert.match(page.text(), /\[settings\.json（只读）\]/);
  assert.match(page.text(), /treeRestore\s+false/);
  assert.match(page.text(), /maxStateBytes/);
  assert.match(page.text(), /改工作区根目录的 \.pi\/settings\.json，然后 \/reload/);
  page.input("\t");
  assert.match(page.text(), /\[开关\]/);
  page.input("q");
  assert.equal(page.closed(), 1);
}));

test("TUI 页面：语言按 简体 → 繁体 → 英文 循环，页面文案随之切换；记录仍在", async () => withHarness({ hasUI: true, useCompatibilityDefaults: false }, async (h) => {
  const page = h.mountCustom();
  await h.command("workspace-history", "settings");
  page.input("\x1b[B"); page.input("\x1b[B"); // 语言
  page.input(" "); // Space 也能改：简体 → 繁体
  await shows(page, /Workspace history 設定/);
  assert.equal((await config(h)).language, "zh-Hant");
  assert.match(page.text(), /繁體中文/);
  assert.match(page.text(), /開關/);
  page.input("\r"); // 繁体 → 英文
  await shows(page, /Workspace history settings/);
  assert.equal((await config(h)).language, "en");
  assert.match(page.text(), /English/);
  assert.match(page.text(), /Switches/);
}));

test("设置页关闭记录：停止记录、/undo 禁用、/diff 仍可看；重新开启后恢复", async () => withHarness({ hasUI: true }, async (h, root) => {
  await h.runTurn("edit", () => write(root, "a.c", "changed\n"));
  const page = h.mountCustom();
  await h.command("workspace-history", "settings");
  page.input("\r"); // 记录 → 关闭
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
  page.input("\r"); // 记录 → 开启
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
    page.input("\x1b[B"); page.input("\r"); // 模式菜单：值不来自标记 → default 选中
    page.input("\x1b[A"); page.input("\x1b[A"); page.input("\x1b[A"); page.input("\r"); // default → direct → review → readonly
    await until(async () => (await config(h)).mode === "readonly", "mode flag");
    await shows(page, /→ 模式\s+readonly（只读）/);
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
    page.input("\x1b[B"); page.input("\r"); // 值来自标记 → readonly 选中
    page.input("\x1b[B"); page.input("\x1b[B"); page.input("\x1b[B"); page.input("\r"); // readonly → review → direct → default
    await until(async () => (await config(h)).mode === undefined, "flag cleared");
    await shows(page, /→ 模式\s+review（审查后写入）/);
    assert.equal(h.state()!.settings.mode, "review", "回落到 settings.json");
  } finally {
    await stale.fire("session_shutdown", {});
    await h.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("改为 readonly 后当前会话立即停止写入，/diff 仍可用", async () => withHarness({ hasUI: true }, async (h, root) => {
  await h.runTurn("edit", () => write(root, "a.c", "agent\n"));
  const page = h.mountCustom();
  await h.command("workspace-history", "settings");
  page.input("\x1b[B"); page.input("\r"); // 模式菜单（值不来自标记 → default 选中）
  page.input("\x1b[A"); page.input("\x1b[A"); page.input("\x1b[A"); page.input("\r"); // default → direct → review → readonly
  await until(async () => (await config(h)).mode === "readonly", "mode flag");
  await shows(page, /→ 模式\s+readonly（只读）/);
  assert.equal(h.status, "⟲ wh:readonly");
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
