import assert from "node:assert/strict";
import path from "node:path";
import { promises as fs } from "node:fs";
import { test } from "node:test";
import { makeNonGit, makePlainGit, makeRepoWorkspace, write } from "./helpers/fixture.ts";
import { GitRunner } from "../src/git.ts";
import { configureProjects, configureRootFiles, describeScope, manifestProjects, resolveScope } from "../src/workspace.ts";
import { setLang } from "../src/i18n.ts";
import { stepsForTurn } from "../src/restore.ts";
import type { TurnRecord } from "../src/types.ts";

const g = new GitRunner(20000);

test("repo 根目录启动：作用域为全部项目", async () => {
  setLang("zh"); // Pin the language for the localized scope description.
  const ws = await makeRepoWorkspace(["app/core", "app/tools"]);
  const scope = await resolveScope(ws.root, g);
  assert.equal(scope.kind, "repo");
  assert.equal(scope.workspaceRoot, ws.root);
  assert.deepEqual(scope.projects.map((p) => p.rel).sort(), ["app/core", "app/tools"]);
  assert.equal(scope.projects[0].root, path.join(ws.root, "app/core"));
  assert.match(describeScope(scope), /repo 工作区/);
  await fs.rm(ws.root, { recursive: true, force: true });
});

test("repo 子项目内启动：作用域只含该子项目（.git 是软链也行）", async () => {
  const ws = await makeRepoWorkspace();
  await write(path.join(ws.root, "app/core"), "src/deep.c", "x\n");
  const scope = await resolveScope(path.join(ws.root, "app/core/src"), g);
  assert.equal(scope.kind, "repo");
  assert.equal(scope.workspaceRoot, ws.root);
  assert.equal(scope.projects.length, 1);
  assert.equal(scope.projects[0].rel, "app/core");
  await fs.rm(ws.root, { recursive: true, force: true });
});

test("嵌套项目选择 cwd 匹配的最长 root，而不是清单首项", async () => {
  const ws = await makeRepoWorkspace(["app", "app/core"]);
  try {
    const scope = await resolveScope(path.join(ws.root, "app/core"), g);
    assert.equal(scope.kind, "repo");
    assert.deepEqual(scope.projects.map((p) => p.rel), ["app/core"]);
    assert.equal(scope.projects[0].root, path.join(ws.root, "app/core"));
  } finally {
    await fs.rm(ws.root, { recursive: true, force: true });
  }
});

test("projects intersects the current scope atomically and preserves unselected manifest boundaries", async (t) => {
  const ws = await makeRepoWorkspace(["parent", "parent/child", "other"]);
  t.after(() => fs.rm(ws.root, { recursive: true, force: true }));
  const scope = await resolveScope(ws.root, g);
  await configureRootFiles(scope, ws.root, ["Readme.txt"]);
  await configureProjects(scope, ["parent/child", "parent", "parent"]);
  const selected = () => scope.projects.map((p) => p.rel);
  assert.deepEqual(selected(), ["parent", "parent/child"]);
  assert.deepEqual(scope.skipped, []);
  assert.deepEqual(scope.rootFiles, ["Readme.txt"]);
  for (const invalid of ["other", "missing", "", "parent/", "./parent", "parent//child", "../parent", "parent/*", path.join(ws.root, "parent")]) {
    await assert.rejects(configureProjects(scope, ["parent", invalid]), /project/i);
    assert.deepEqual(selected(), ["parent", "parent/child"]);
  }
  await configureProjects(scope, ["parent"]);
  await configureProjects(scope, []);
  assert.deepEqual(selected(), ["parent"]);
  assert.deepEqual(manifestProjects(scope).map((p) => p.rel), ws.projects);
  const overlap = { id: "old", seq: 1, projects: [{ project: "parent", files: [{ path: "child/main.c" }], unavailablePaths: [] }] } as unknown as TurnRecord;
  assert.throws(() => stepsForTurn(overlap, "undo", scope), { name: "RestoreConflictError" });
  await fs.unlink(path.join(ws.root, "other/.git"));
  await assert.rejects(configureRootFiles(scope, ws.root, ["other/main.c"]), /overlaps manifest/);
  await fs.appendFile(path.join(ws.root, ".repo/project.list"), "# changed\n");
  await assert.rejects(configureProjects(scope, ["parent"]), /project.list changed/);
});

test("cwd-scoped projects cannot expand to ancestors, children or siblings, or select plain Git", async (t) => {
  const ws = await makeRepoWorkspace(["parent", "parent/child", "sibling"]), plain = await makePlainGit();
  t.after(async () => { await Promise.all([ws.root, plain.root].map((dir) => fs.rm(dir, { recursive: true, force: true }))); });
  for (const cwd of ["parent", "parent/child"]) {
    const scope = await resolveScope(path.join(ws.root, cwd), g);
    assert.deepEqual(manifestProjects(scope).map((p) => p.rel), ws.projects);
    await configureProjects(scope, ws.projects);
    assert.deepEqual(scope.projects.map((p) => p.rel), [cwd], "workspace-wide presets do not expand startup scope");
    await configureProjects(scope, [cwd]);
    for (const rel of ws.projects.filter((p) => p !== cwd)) await assert.rejects(configureProjects(scope, [rel]), /scope/);
    assert.deepEqual(scope.projects.map((p) => p.rel), [cwd]);
    assert.deepEqual(scope.skipped, []);
  }
  const git = await resolveScope(plain.root, g);
  await configureProjects(git, []);
  await assert.rejects(configureProjects(git, ["."]), /repo/);
});

test("manifest validation is bounded and preserves the order of valid and skipped projects", async (t) => {
  const { root } = await makeNonGit();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const names = Array.from({ length: 20 }, (_, i) => `p${i}`);
  await Promise.all(names.map((name) => fs.mkdir(path.join(root, name))));
  await write(root, ".repo/project.list", names.join("\n"));
  const runner = new GitRunner();
  let active = 0, peak = 0;
  runner.topLevel = async (dir) => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, dir.endsWith("p0") ? 20 : 5));
    active--;
    return /p[03]$/.test(dir) ? null : dir;
  };
  const scope = await resolveScope(root, runner);
  assert.ok(peak > 1 && peak <= 8, `peak ${peak}`);
  assert.deepEqual(scope.skipped, ["p0", "p3"]);
  assert.deepEqual(scope.projects.map((p) => p.rel), names.filter((p) => !scope.skipped.includes(p)));
  await assert.rejects(configureProjects(scope, ["p3"]), /project/);
});

test("project.list 过滤绝对路径、父目录、NUL 与重复项", async () => {
  const ws = await makeRepoWorkspace();
  try {
    await fs.appendFile(
      path.join(ws.root, ".repo", "project.list"),
      `${path.join(ws.root, "app/core")}\n../escape\napp/../app/core\napp/\0bad\nC:\\escape\napp/core\napp/./core\n`,
      "utf8",
    );
    const scope = await resolveScope(ws.root, g);
    assert.equal(scope.kind, "repo");
    assert.deepEqual(scope.projects.map((p) => p.rel).sort(), ["app/core", "app/tools"]);
    assert.deepEqual(scope.skipped, [path.join(ws.root, "app/core"), "../escape", "app/../app/core", "app/\0bad", "C:\\escape"]);
  } finally {
    await fs.rm(ws.root, { recursive: true, force: true });
  }
});

test("project.list 里坏掉的项目被跳过", async () => {
  const ws = await makeRepoWorkspace();
  await fs.mkdir(path.join(ws.root, "app/broken"), { recursive: true });
  await fs.appendFile(path.join(ws.root, ".repo/project.list"), "app/broken\napp/missing\n", "utf8");
  const scope = await resolveScope(ws.root, g);
  assert.equal(scope.projects.length, 2);
  assert.deepEqual(scope.skipped.sort(), ["app/broken", "app/missing"]);
  await fs.rm(ws.root, { recursive: true, force: true });
});

test("manifest subdirectory, symlink escape and disappeared list never silently widen scope", async () => {
  const ws = await makeRepoWorkspace(["app/core"]);
  const external = await makePlainGit();
  try {
    await fs.mkdir(path.join(ws.root, "app/core/not-a-project"));
    await fs.symlink(external.root, path.join(ws.root, "escaped"));
    await fs.appendFile(path.join(ws.root, ".repo/project.list"), "escaped\napp/core/not-a-project\n");
    const scope = await resolveScope(ws.root, g);
    assert.deepEqual(scope.projects.map((p) => p.rel), ["app/core"]);
    assert.deepEqual(scope.skipped, ["escaped", "app/core/not-a-project"]);
    assert.match(scope.reason!, /topLevel mismatch/);
    await fs.unlink(path.join(ws.root, ".repo/project.list"));
    const disabled = await resolveScope(path.join(ws.root, "app/core"), g);
    assert.equal(disabled.kind, "none");
    assert.match(disabled.reason!, /project\.list/);
  } finally { await Promise.all([ws.root, external.root].map((root) => fs.rm(root, { recursive: true, force: true }))); }
});

test("rootFiles is exact, root-only and cannot cover metadata, projects or symlink ancestors", async () => {
  const ws = await makeRepoWorkspace(["app/core"]);
  const outside = await makeNonGit();
  try {
    await fs.symlink(outside.root, path.join(ws.root, "linkdir"));
    await fs.symlink(path.join(outside.root, "readme.txt"), path.join(ws.root, "pointer"));
    const scope = await resolveScope(ws.root, g);
    await configureRootFiles(scope, ws.root, ["Readme.txt", "missing/new", "pointer", "Readme.txt"]);
    assert.deepEqual(scope.rootFiles, ["Readme.txt", "missing/new", "pointer"]);
    assert.deepEqual(scope.projects.map((p) => p.rel), ["app/core"], "root extras never enter the Git worktree list");
    for (const name of ["../x", "app/core", "app/core/main.c", ".git/config", ".repo/x", ".agents/state/x", ".any/agent/state/x", "linkdir/x", "**/x", "app"]) {
      await assert.rejects(configureRootFiles(scope, ws.root, [name]), Error, name);
      assert.ok(!scope.rootFiles?.length);
      assert.ok(!scope.projects.some((p) => p.rel === ""));
    }
    await assert.rejects(configureRootFiles(scope, ws.root, ["future", "future/item"]), /overlap/i);
    await configureRootFiles(scope, path.join(ws.root, "app/core"), ["Readme.txt"]);
    assert.ok(!scope.rootFiles);
  } finally { await Promise.all([ws.root, outside.root].map((root) => fs.rm(root, { recursive: true, force: true }))); }
});

test("纯 git 项目：单项目，rel 为 '.'", async () => {
  const { root } = await makePlainGit();
  const scope = await resolveScope(root, g);
  assert.equal(scope.kind, "git");
  assert.equal(scope.workspaceRoot, root);
  assert.deepEqual(scope.projects.map((p) => [p.rel, p.key]), [[".", "_root"]]);
  await fs.mkdir(path.join(root, "out"), { recursive: true });
  const sub = await resolveScope(path.join(root, "out"), g);
  assert.equal(sub.kind, "git");
  assert.equal(sub.workspaceRoot, root);
  await fs.rm(root, { recursive: true, force: true });
});

test("非 git 目录：不可用并给出原因", async () => {
  setLang("zh");
  const { root } = await makeNonGit();
  const scope = await resolveScope(root, g);
  assert.equal(scope.kind, "none");
  assert.equal(scope.projects.length, 0);
  assert.match(scope.reason!, /不是 git 仓库/);
  await fs.rm(root, { recursive: true, force: true });
});
