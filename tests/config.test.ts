import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { makePlainGit, makeRepoWorkspace, tmpDir, write } from "./helpers/fixture.ts";
import { applyModeFlag, canonicalMode, DEFAULT_SETTINGS, ensureStateDir, isFeatureEnabled, readModeFlag, readOptions, resolveStorage, setEnabledFlag, setModeFlag, setOption, STATE_DIR_NAME } from "../src/config.ts";
import { safeJoin } from "../src/util.ts";
import { optionRows, parseOption } from "../src/settings-options.ts";
import { createHarness } from "./helpers/harness.ts";

test("默认存储目录：.pi/agent/state/<name>；有 .agents/ 时用 .agents/state/<name>", async () => {
  const { root } = await makePlainGit();
  const s1 = await resolveStorage(root, ".pi", { trusted: true });
  assert.equal(s1.settings.mode, "readonly");
  assert.equal(s1.stateDir, path.join(root, ".pi", "agent", "state", STATE_DIR_NAME));
  await fs.mkdir(path.join(root, ".agents"), { recursive: true });
  const s2 = await resolveStorage(root, ".pi", { trusted: true });
  assert.equal(s2.stateDir, path.join(root, ".agents", "state", STATE_DIR_NAME));
  await fs.rm(root, { recursive: true, force: true });
});

test("settings.json 覆盖 enabled / gitActions；stateDir 不允许写出项目（仅受信任时读取）", async () => {
  const { root } = await makePlainGit();
  await write(root, ".pi/settings.json", JSON.stringify({ workspaceHistoryForPi: { stateDir: "../outside", enabled: false, mode: "legacy", gitActions: false, untrackedFiles: "no" } }));
  const trusted = await resolveStorage(root, ".pi", { trusted: true });
  assert.equal(trusted.stateDir, path.join(root, ".pi", "agent", "state", STATE_DIR_NAME));
  assert.equal(trusted.settings.enabled, false);
  assert.equal(trusted.settings.mode, "direct", "旧名 legacy 被规范化");
  assert.equal(trusted.settings.gitActions, false);
  assert.equal(trusted.settings.untrackedFiles, "no");
  const untrusted = await resolveStorage(root, ".pi", { trusted: false });
  assert.equal(untrusted.settings.enabled, true);
  assert.equal(untrusted.settings.mode, "readonly");
  assert.equal(untrusted.stateDir, path.join(root, ".pi", "agent", "state", STATE_DIR_NAME));
  await fs.rm(root, { recursive: true, force: true });
});

test("状态目录自忽略：写入 .gitignore(*)，项目 git status 看不到它", async () => {
  const { root } = await makePlainGit();
  const s = await resolveStorage(root, ".pi", { trusted: true });
  await ensureStateDir(s.stateDir);
  await fs.writeFile(path.join(s.stateDir, "x.bin"), "data", "utf8");
  assert.equal(await fs.readFile(path.join(s.stateDir, ".gitignore"), "utf8"), "*\n");
  const { execFile } = await import("node:child_process");
  const out = await new Promise<string>((resolve, reject) =>
    execFile("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: root }, (e, so) => (e ? reject(e) : resolve(so.toString()))),
  );
  assert.equal(out.includes(STATE_DIR_NAME), false);
  await fs.rm(root, { recursive: true, force: true });
});

test("开关优先级：config.json > settings.json > 默认 on", async () => {
  const dir = await tmpDir("wsfp-cfg");
  const s = await resolveStorage(dir, ".pi", { trusted: true });
  assert.equal(await isFeatureEnabled(s), true);
  await setEnabledFlag(s, false);
  assert.equal(await isFeatureEnabled(s), false);
  await setEnabledFlag(s, true);
  assert.equal(await isFeatureEnabled(s), true);
  assert.match(await fs.readFile(s.configPath, "utf8"), /"enabled": true/);
  await fs.rm(dir, { recursive: true, force: true });
});

test("模式名：observer/restore/legacy 作为别名映射到 readonly/review/direct；非法值回落默认", async () => {
  assert.equal(canonicalMode("observer"), "readonly");
  assert.equal(canonicalMode("restore"), "review");
  assert.equal(canonicalMode("legacy"), "direct");
  assert.equal(canonicalMode("readonly"), "readonly");
  assert.equal(canonicalMode("REVIEW"), "review");
  assert.equal(canonicalMode("constructor"), undefined);
  assert.equal(canonicalMode("safe"), undefined);
  assert.equal(canonicalMode(undefined), undefined);
  const dir = await tmpDir("wsfp-mode");
  try {
    await write(dir, ".pi/settings.json", JSON.stringify({ workspaceHistoryForPi: { mode: "restore" } }));
    assert.equal((await resolveStorage(dir, ".pi", { trusted: true })).settings.mode, "review");
    await write(dir, ".pi/settings.json", JSON.stringify({ workspaceHistoryForPi: { mode: "yolo" } }));
    assert.equal((await resolveStorage(dir, ".pi", { trusted: true })).settings.mode, "readonly");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("模式开关优先级：config.json 的 mode 标记 > settings.json；清除标记后回落", async () => {
  const dir = await tmpDir("wsfp-mode-flag");
  try {
    await write(dir, ".pi/settings.json", JSON.stringify({ workspaceHistoryForPi: { mode: "review" } }));
    const s = await resolveStorage(dir, ".pi", { trusted: true });
    assert.equal(await readModeFlag(s.configPath), undefined);
    await setModeFlag(s, "direct");
    assert.equal(await readModeFlag(s.configPath), "direct");
    const withFlag = await resolveStorage(dir, ".pi", { trusted: true });
    assert.equal(withFlag.settings.mode, "review", "resolveStorage 本身只读 settings.json");
    await applyModeFlag(withFlag);
    assert.equal(withFlag.settings.mode, "direct", "标记优先于 settings.json");
    assert.match(await fs.readFile(s.configPath, "utf8"), /"mode": "direct"/);
    await setModeFlag(s, undefined);
    assert.equal(await readModeFlag(s.configPath), undefined);
    assert.doesNotMatch(await fs.readFile(s.configPath, "utf8"), /"mode"/);
    const cleared = await resolveStorage(dir, ".pi", { trusted: true });
    await applyModeFlag(cleared);
    assert.equal(cleared.settings.mode, "review", "清除后回落到 settings.json");
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test("new .agents directory does not split an existing workspace write lock", async () => {
  const dir = await tmpDir("wsfp-single-state");
  try {
    const orig = await resolveStorage(dir, ".pi", {trusted:true}); await ensureStateDir(orig.stateDir);
    await fs.mkdir(path.join(dir, ".agents"), {mode:0o700});
    assert.equal((await resolveStorage(dir,".pi",{trusted:true})).stateDir, orig.stateDir);
    await fs.mkdir(path.join(dir,".agents","state",STATE_DIR_NAME),{recursive:true,mode:0o700});
    await assert.rejects(resolveStorage(dir,".pi",{trusted:true}),/Two workspace history/);
  } finally {await fs.rm(dir,{recursive:true,force:true});}
});

test("destructive modes need trusted opt-in and budgets are finite", async () => {
  const dir = await tmpDir("wsfp-policy");
  try {
    await write(dir, ".pi/settings.json", JSON.stringify({workspaceHistoryForPi:{treeRestore:true,gitActions:true,rootFiles:["build_f136.sh"],maxConcurrency:9999,maxFileBytes:2**40,turnTimeoutMs:-1}}));
    const trusted=(await resolveStorage(dir,".pi",{trusted:true})).settings;
    const untrusted=(await resolveStorage(dir,".pi",{trusted:false})).settings;
    assert.equal(trusted.treeRestore,true);assert.deepEqual(trusted.rootFiles,["build_f136.sh"]);
    assert.ok(trusted.maxFileBytes<=128*2**20 && trusted.maxConcurrency<=16 && trusted.turnTimeoutMs>0);
    assert.equal(untrusted.treeRestore,false);assert.equal(untrusted.gitActions,false);assert.deepEqual(untrusted.rootFiles,[]);
  } finally { await fs.rm(dir,{recursive:true,force:true}); }
});

test("advanced settings cover every non-live key, reject invalid values, preserve unrelated config and allow reset", async (t) => {
  const { root } = await makePlainGit();
  let h: Awaited<ReturnType<typeof createHarness>> | undefined;
  t.after(async () => {
    await h?.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  });
  const settings = JSON.stringify({ anotherExtension: true, workspaceHistoryForPi: {
    undo: { defaultAction: "conversation", allowFileRestore: false, allowConversationRestore: true },
    tree: { restoreFiles: false }, capture: { untrackedFiles: "agent", protectUserChanges: true },
    maxConcurrency: 5,
  } });
  await write(root, ".pi/settings.json", settings);
  const storage = await resolveStorage(root, ".pi", { trusted: true });
  assert.partialDeepStrictEqual(storage.settings, {
    conversationRestore: true, fileRestore: false, treeRestore: false, undoDefault: "conversation",
    protectUserChanges: true, untrackedFiles: "agent",
  });
  const rows = optionRows(storage.settings, {});
  assert.deepEqual(rows.map((r) => r.key).sort(),
    [...Object.keys(DEFAULT_SETTINGS).filter((k) => !["mode", "enabled", "language"].includes(k)), "conversationRestore"].sort());
  for (const row of rows) assert.deepEqual(parseOption(row.key, row.raw).value, storage.settings[row.key as keyof typeof storage.settings]);
  for (const [key, input] of [["__proto__", "true"], ["maxConcurrency", "17"], ["retainSessions", "0"], ["maxFileBytes", "-1"],
    ["turnTimeoutMs", "5.5"], ["log", "yes"], ["rootFiles", "123"], ["projects", "[null]"], ["undoDefault", "git"]]) {
    assert.throws(() => parseOption(key, input), key);
  }
  await setEnabledFlag(storage, false);
  await assert.rejects(setOption(storage, "maxStateBytes", 1), /maxStateBytes/);
  await setOption(storage, "maxConcurrency", 2);
  await setOption(storage, "fileRestore", true);
  const flags = await readOptions(storage.configPath);
  assert.deepEqual(flags, { maxConcurrency: 2, fileRestore: true });
  assert.equal(optionRows(storage.settings, flags).find((r) => r.key === "fileRestore")!.fromFlag, true);
  await setOption(storage, "fileRestore", undefined);
  assert.equal(await isFeatureEnabled(storage), false);
  h = await createHarness({ cwd: root, useCompatibilityDefaults: false });
  assert.equal(h.state()!.settings.fileRestore, false);
  assert.equal(h.state()!.settings.maxConcurrency, 2);
  assert.equal(await fs.readFile(path.join(root, ".pi/settings.json"), "utf8"), settings);
});

test("/workspace-history settings RPC: validate scoped paths, confirm, persist, reload and clear overrides", async () => {
  const { root } = await makeRepoWorkspace();
  const opts = { cwd: root, mode: "rpc", hasUI: true, useCompatibilityDefaults: false };
  let h = await createHarness(opts);
  try {
    const open = () => h.command("workspace-history", "settings");
    const inputs = ['["invalid-project"]', '["app/core"]', '["app/core/main.c"]', '["Readme.txt"]', '0', '4'];
    h.ctx.ui.input = async () => inputs.shift();
    h.choices.push("projects"); await open();
    h.choices.push("rootFiles"); await open();
    h.choices.push("maxConcurrency"); await open();
    h.choices.push("fileRestore", "false"); await open();
    assert.deepEqual(inputs, []);
    assert.equal(h.state()!.settings.fileRestore, true, "advanced settings are not hot-swapped");
    assert.deepEqual(await readOptions(h.state()!.storage!.configPath), {
      projects: ["app/core"], rootFiles: ["Readme.txt"], maxConcurrency: 4, fileRestore: false,
    });
    await h.fire("session_shutdown", {});
    h = await createHarness(opts);
    assert.equal(h.state()!.settings.fileRestore, false);
    assert.deepEqual(h.state()!.scope!.projects.map((p) => p.rel), ["app/core"]);
    assert.deepEqual(h.state()!.scope!.rootFiles, ["Readme.txt"]);
    h.ctx.ui.select = async (_title, choices) => choices.includes("fileRestore") ? "fileRestore" : choices.at(-1);
    await open();
    assert.equal((await readOptions(h.state()!.storage!.configPath)).fileRestore, undefined);
  } finally {
    await h.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a setting revoking file writes blocks stale sessions before /reload", async () => {
  const { root } = await makePlainGit();
  const h = await createHarness({ cwd: root });
  try {
    await h.runTurn("edit", () => write(root, "a.c", "kept"));
    const storage = await resolveStorage(root, ".pi", { trusted: true });
    await setOption(storage, "fileRestore", false);
    await h.command("undo", "--files-only");
    assert.equal(await fs.readFile(path.join(root, "a.c"), "utf8"), "kept");
    assert.match(h.log.at(-1)!.message, /重新加载|reload/);
  } finally {
    await h.fire("session_shutdown", {});
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("safeJoin 拒绝越界与 .git 路径", () => {
  assert.equal(safeJoin("/r", "a/b.c"), "/r/a/b.c");
  assert.equal(safeJoin("/r", "../x"), null);
  assert.equal(safeJoin("/r", "a/../b"), null);
  assert.equal(safeJoin("/r", "/abs"), null);
  assert.equal(safeJoin("/r", ".git/config"), null);
  assert.equal(safeJoin("/r", "a/.git/x"), null);
  assert.equal(safeJoin("/r", ""), null);
});
