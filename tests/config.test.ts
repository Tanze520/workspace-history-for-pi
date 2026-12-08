import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { makePlainGit, makeRepoWorkspace, tmpDir, write } from "./helpers/fixture.ts";
import { ensureStateDir, isFeatureEnabled, resolveStorage, setEnabledFlag, STATE_DIR_NAME } from "../src/config.ts";
import { safeJoin } from "../src/util.ts";

test("默认存储目录：.pi/agent/state/<name>；有 .agents/ 时用 .agents/state/<name>", async () => {
  const { root } = await makePlainGit();
  const s1 = await resolveStorage(root, ".pi", { trusted: true });
  assert.equal(s1.settings.mode, "observer");
  assert.equal(s1.stateDir, path.join(root, ".pi", "agent", "state", STATE_DIR_NAME));
  await fs.mkdir(path.join(root, ".agents"), { recursive: true });
  const s2 = await resolveStorage(root, ".pi", { trusted: true });
  assert.equal(s2.stateDir, path.join(root, ".agents", "state", STATE_DIR_NAME));
  await fs.rm(root, { recursive: true, force: true });
});

test("settings.json 覆盖 enabled / gitActions；stateDir 不允许写出项目（仅受信任时读取）", async () => {
  const { root } = await makePlainGit();
  await write(root, ".pi/settings.json", JSON.stringify({ workspaceHistoryForPi: { stateDir: "../outside", enabled: false, mode: "observer", gitActions: false, untrackedFiles: "no" } }));
  const trusted = await resolveStorage(root, ".pi", { trusted: true });
  assert.equal(trusted.stateDir, path.join(root, ".pi", "agent", "state", STATE_DIR_NAME));
  assert.equal(trusted.settings.enabled, false);
  assert.equal(trusted.settings.mode, "observer");
  assert.equal(trusted.settings.gitActions, false);
  assert.equal(trusted.settings.untrackedFiles, "no");
  const untrusted = await resolveStorage(root, ".pi", { trusted: false });
  assert.equal(untrusted.settings.enabled, true);
  assert.equal(untrusted.settings.mode, "observer");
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

test("safeJoin 拒绝越界与 .git 路径", () => {
  assert.equal(safeJoin("/r", "a/b.c"), "/r/a/b.c");
  assert.equal(safeJoin("/r", "../x"), null);
  assert.equal(safeJoin("/r", "a/../b"), null);
  assert.equal(safeJoin("/r", "/abs"), null);
  assert.equal(safeJoin("/r", ".git/config"), null);
  assert.equal(safeJoin("/r", "a/.git/x"), null);
  assert.equal(safeJoin("/r", ""), null);
});
