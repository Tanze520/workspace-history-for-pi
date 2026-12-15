import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Capture } from "../src/capture.ts";
import { DEFAULT_SETTINGS } from "../src/config.ts";
import { GitRunner, type GitRunOptions } from "../src/git.ts";
import type { Store } from "../src/store.ts";
import type { Ref, Settings } from "../src/types.ts";
import { sha256 } from "../src/util.ts";
import { configureProjects, configureRootFiles, resolveScope } from "../src/workspace.ts";
import { git, makePlainGit, makeRepoWorkspace, write } from "./helpers/fixture.ts";

class MemoryStore {
  stateDir: string;
  blobs = new Map<string, Buffer>();
  constructor(root: string) { this.stateDir = path.join(root, ".private-state"); }
  async putBlob(data: Buffer): Promise<Ref> {
    const id = sha256(data);
    this.blobs.set(id, data);
    return { sha256: id, size: data.length };
  }
  async putCompressed(data: Buffer): Promise<Ref> { return this.putBlob(data); }
}

const info = { prompt: "resource", userEntryId: "placeholder-u", beforeLeafId: "placeholder-p", startedAt: "before", canUndoConversation: true, generation: 7 };
const input = { seq: 1, sessionId: "resource", finalLeafId: "end", generation: 7 };
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

async function setup(t: TestContext, patch: Partial<Settings> = {}, repo?: { projects: string[]; cwd?: string }) {
  const { root } = repo ? await makeRepoWorkspace(repo.projects) : await makePlainGit();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runner = new GitRunner();
  const original = runner.run;
  const calls: Array<{ cwd: string; args: string[] }> = [];
  runner.run = function (cwd: string, args: string[], opts: GitRunOptions = {}) {
    calls.push({ cwd, args });
    return original.call(this, cwd, args, { ...opts, env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null", ...opts.env } });
  };
  const cwd = path.join(root, repo?.cwd ?? "");
  const scope = await resolveScope(cwd, runner);
  if (patch.rootFiles) await configureRootFiles(scope, cwd, patch.rootFiles);
  if (patch.projects) await configureProjects(scope, patch.projects);
  calls.length = 0;
  const store = new MemoryStore(root), warnings: string[] = [], settings: Settings = { ...DEFAULT_SETTINGS, mode: "direct", untrackedFiles: "all", ...patch };
  const capture = new Capture(scope, runner, store as unknown as Store, settings, (m) => warnings.push(m));
  t.after(async () => { capture.cancel(); await capture.drain(); });
  const before = async () => { assert.ok(capture.beginBefore(info)); await capture.waitBefore(); };
  const finish = () => capture.settle(input);
  return { root, runner, capture, store, scope, warnings, settings, calls, before, finish };
}

test("single dirty file, dirty path union and accumulated turn bytes fail closed", async (t) => {
  const s = await setup(t, { maxFileBytes: 8, maxPathsPerTurn: 2 });
  await write(s.root, "big", "x".repeat(9));
  await s.before();
  assert.equal(await s.finish(), null);
  assert.match(s.capture.failureReason!, /maxFileBytes/);
  await fs.rm(path.join(s.root, "big"));
  await write(s.root, "a", "a");
  await write(s.root, "b", "b");
  await s.before();
  await fs.rm(path.join(s.root, "a"));
  await write(s.root, "c", "c");
  assert.equal(await s.finish(), null);
  assert.match(s.capture.failureReason!, /maxPathsPerTurn/);
  s.settings.maxPathsPerTurn = 100;
  s.settings.maxFileBytes = 5000;
  s.settings.maxTurnBytes = 1800;
  await write(s.root, "b", "x".repeat(1000));
  await s.before();
  assert.ok(!s.capture.failed, s.capture.failureReason);
  await write(s.root, "b", "y".repeat(1000));
  assert.equal(await s.finish(), null);
  assert.match(s.warnings.at(-1)!, /maxTurnBytes/);
});

test("old Git blob is size-checked and charged before requesting any fallback payload", async (t) => {
  const s = await setup(t, { maxFileBytes: 1024 });
  await write(s.root, "a.c", "x".repeat(2048));
  await git(s.root, "commit", "-qam", "large clean old blob");
  for (const expected of [/maxFileBytes/, /maxTurnBytes/]) {
    await git(s.root, "checkout", "--", "a.c");
    await s.before();
    assert.ok(!s.capture.failed, s.capture.failureReason);
    await write(s.root, "a.c", "s");
    s.calls.length = 0;
    assert.equal(await s.finish(), null);
    assert.match(s.capture.failureReason!, expected);
    assert.ok(s.calls.some((c) => c.args.includes("--batch-check")));
    assert.ok(!s.calls.some((c) => c.args.includes("--batch") || c.args[1] === "blob"));
    s.settings.maxFileBytes = 4096;
    s.settings.maxTurnBytes = 1800;
  }
});

test("status/index faults on either side, Git overflow, and scope loss never become clean observations", async (t) => {
  const s = await setup(t);
  for (const method of ["statusPorcelain", "indexRaw"] as const) {
    const original = s.runner[method];
    for (const phase of ["before", "after"]) {
      if (phase === "after") await s.before();
      s.runner[method] = async () => { throw new Error(`injected ${phase} ${method}`); };
      if (phase === "before") await s.before();
      assert.equal(await s.finish(), null);
      assert.match(s.capture.failureReason!, new RegExp(`injected ${phase} ${method}`));
      Object.assign(s.runner, { [method]: original });
    }
  }
  s.settings.maxGitOutputBytes = 3;
  await s.before();
  assert.equal(await s.finish(), null);
  assert.match(s.capture.failureReason!, /maxGitOutputBytes/);
  s.settings.maxGitOutputBytes = DEFAULT_SETTINGS.maxGitOutputBytes;
  await s.before();
  await fs.rename(path.join(s.root, ".git"), path.join(s.root, ".git-away"));
  assert.equal(await s.finish(), null);
  assert.match(s.capture.failureReason!, /topLevel|repository/);
});

test("active-time deadline reports a reason and kills Git instead of waiting for gitTimeoutMs", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX sleep alias");
  const s = await setup(t, { turnTimeoutMs: 80, gitTimeoutMs: 5000 });
  s.runner.statusPorcelain = async function (cwd) {
    await this.run(cwd, ["-c", "alias.wait=!sleep 30", "wait"]);
    return [];
  };
  const start = performance.now();
  await s.before();
  assert.equal(await s.finish(), null);
  await s.capture.drain();
  assert.match(s.capture.failureReason!, /turnTimeoutMs/);
  assert.ok(performance.now() - start < 5000);
  assert.equal((await s.runner.run(s.root, ["--version"])).code, 0);
});

test("cancel suppresses a late after result; drain waits for an already-started blob write", async (t) => {
  const s = await setup(t);
  await s.before();
  await write(s.root, "a.c", "new");
  const writeStarted = deferred(), release = deferred(), save = s.store.putBlob.bind(s.store);
  s.store.putBlob = async (data) => { writeStarted.resolve(); await release.promise; return save(data); };
  const old = s.finish();
  await writeStarted.promise;
  s.capture.cancel();
  let drained = false;
  const drain = s.capture.drain().then(() => { drained = true; });
  try {
    assert.equal(await old, null);
    assert.equal((await s.runner.run(s.root, ["--version"])).code, 0);
    assert.equal(drained, false);
    assert.equal(s.warnings.length, 0);
  } finally { release.resolve(); await drain; }
  s.store.putBlob = save;
  await s.before();
  await write(s.root, "a.c", "newer");
  const record = await s.finish();
  assert.equal(record?.userEntryId, info.userEntryId);
  assert.equal(record?.beforeLeafId, info.beforeLeafId);
  assert.equal(s.capture.failed, false);
});

test("normal expands Git-reported directories with Git ignore rules, but refuses embedded worktrees", async (t) => {
  const s = await setup(t, { untrackedFiles: "normal" });
  await s.before();
  await write(s.root, "newdir/file", "wanted");
  await write(s.root, "out/file", "ignored");
  assert.deepEqual((await s.finish())?.projects[0].files.map((f) => f.path), ["newdir/file"]);
  await fs.mkdir(path.join(s.root, "nested"));
  await git(path.join(s.root, "nested"), "init", "-q");
  await write(path.join(s.root, "nested"), "a", "embedded");
  await s.before();
  assert.equal(await s.finish(), null);
  assert.match(s.capture.failureReason!, /directory|embedded/);
});

const nested = { projects: ["parent", "parent/child"] };

for (const untrackedFiles of ["normal", "all"] as const) {
  test(`${untrackedFiles}: listed nested worktrees belong to the innermost project, not their parents`, async (t) => {
    const projects = [...nested.projects, "parent/child/deep"];
    const s = await setup(t, { untrackedFiles, maxPathsPerTurn: 3 }, { projects });
    await write(s.root, "parent/child/deep/old", "user");
    await s.before();
    assert.ok(!s.capture.failed, s.capture.failureReason);
    if (untrackedFiles === "normal") assert.ok(!s.calls.some((c) => c.args.includes("--untracked-files=all")));
    await write(s.root, "parent/child-neighbor/file", "parent");
    await write(s.root, "parent/child/main.c", "child");
    await write(s.root, "parent/child/deep/old", "changed");
    const turn = await s.finish();
    assert.ok(turn, s.capture.failureReason);
    assert.deepEqual(turn.projects.map((p) => [p.project, p.files.map((f) => f.path)]), [
      ["parent", ["child-neighbor/file"]], ["parent/child", ["main.c"]], ["parent/child/deep", ["old"]],
    ]);
    assert.deepEqual(turn.projects.map((p) => p.d0Paths), [[], [], ["old"]]);
    await fs.mkdir(path.join(s.root, "parent/unknown"));
    await git(path.join(s.root, "parent/unknown"), "init", "-q");
    await write(s.root, "parent/unknown/file", "unknown");
    await s.before();
    assert.equal(await s.finish(), null);
    assert.match(s.capture.failureReason!, /embedded repository/);
  });
}

test("cwd and project filters retain unselected child boundaries, even when the child disappears", async (t) => {
  for (const cwd of ["parent", ""]) {
    const s = await setup(t, { projects: ["parent"] }, { ...nested, cwd });
    await s.before();
    await write(s.root, "parent/child/main.c", "not selected");
    await write(s.root, "parent/main.c", "selected");
    const turn = await s.finish();
    assert.ok(turn, s.capture.failureReason);
    assert.deepEqual(turn.projects.map((p) => [p.project, p.files.map((f) => f.path)]), [["parent", ["main.c"]]]);
    assert.ok(s.calls.every((c) => !c.cwd.endsWith("child") || !c.args.includes("status")));
    await s.before();
    await fs.unlink(path.join(s.root, "parent/child/.git"));
    assert.equal(await s.finish(), null);
    assert.match(s.capture.failureReason!, /topLevel/);
  }
});

test("a filtered subtree checks excluded ancestors with batched literal paths, never a full parent status", async (t) => {
  const projects = ["parent/mid/a", "parent/mid/b"];
  const s = await setup(t, { projects }, { projects: ["parent", "parent/mid", ...projects] });
  const parent = path.join(s.root, "parent"), mid = path.join(parent, "mid");
  await s.before();
  await write(mid, "a/new", "selected");
  const turn = await s.finish();
  assert.ok(turn, s.capture.failureReason);
  assert.deepEqual(turn.projects.map((p) => p.project), [projects[0]]);
  assert.equal(s.calls.filter((c) => c.cwd === mid && c.args.includes("ls-files")).length, 2);
  assert.ok(!s.calls.some((c) => (c.cwd === mid || c.cwd === parent) && c.args.includes("status")));
  await s.before();
  await git(parent, "add", "--", "mid");
  assert.equal(await s.finish(), null);
  assert.match(s.capture.failureReason!, /overlap/);
});

test("a clean gitlink is not an independent nested worktree, even from the child", async (t) => {
  for (const cwd of ["", "parent/child"]) {
    const s = await setup(t, {}, { ...nested, cwd });
    const parent = path.join(s.root, "parent");
    await git(parent, "add", "--", "child");
    await git(parent, "commit", "-qm", "gitlink");
    await s.before();
    assert.equal(await s.finish(), null);
    assert.match(s.capture.failureReason!, /submodule|overlap/);
  }
});

test("a parent tracking even a clean file under a child is rejected on either side", async (t) => {
  const s = await setup(t, { untrackedFiles: "normal" }, nested);
  const parent = path.join(s.root, "parent");
  await s.before();
  const oid = (await git(parent, "hash-object", "-w", "child/main.c")).trim();
  await git(parent, "update-index", "--add", "--cacheinfo", `100644,${oid},child/main.c`);
  assert.equal(await s.finish(), null);
  assert.match(s.capture.failureReason!, /overlap/);
  await git(parent, "commit", "-qm", "tracked overlap");
  await s.before();
  assert.equal(await s.finish(), null);
  assert.match(s.capture.failureReason!, /overlap/);
});

test("agent captures only first tool preimages and visible new targets, alongside tracked edits", async (t) => {
  const s = await setup(t, { untrackedFiles: "agent" });
  const target = (rel: string) => s.capture.observeToolPath(path.join(s.root, rel));
  await write(s.root, "old.txt", "existing");
  await write(s.root, "unrelated", "private");
  await write(s.root, "out/existing", "private");
  await write(s.root, "new/f", "private sibling in an existing untracked directory");
  await s.before();
  await Promise.all(["old.txt", "new/[file]", "out/existing", "out/new", "a.c"].map(target));
  await write(s.root, "old.txt", "intermediate");
  await target("old.txt");
  await write(s.root, "old.txt", "final");
  await write(s.root, "new/[file]", "created");
  await write(s.root, "new/f", "private");
  await write(s.root, "unrelated", "private changed");
  await write(s.root, "out/existing", "private changed");
  await write(s.root, "out/new", "private new");
  await write(s.root, "a.c", "tracked");
  const turn = await s.finish();
  assert.ok(turn, s.capture.failureReason);
  const [p] = turn.projects;
  assert.equal(p.untrackedFiles, "agent");
  assert.deepEqual(p.files.map((f) => f.path).sort(), ["a.c", "new/[file]", "old.txt"]);
  assert.deepEqual(p.d0Paths, ["old.txt"]);
  const old = p.files.find((f) => f.path === "old.txt")!;
  assert.equal(s.store.blobs.get(old.before!.sha256)?.toString(), "existing");
  assert.equal(s.store.blobs.get(old.after!.sha256)?.toString(), "final");
  assert.equal(p.files.find((f) => f.path === "new/[file]")!.beforeSource, "absent");
  assert.ok([...s.store.blobs.values()].every((data) => !data.toString().includes("private")));
  assert.ok(!s.calls.some((c) => c.args.includes("--untracked-files=agent")));
  await s.before();
  await write(s.root, "old.txt", "no new tool call");
  assert.equal(await s.finish(), null);
  assert.ok(!s.capture.failed, s.capture.failureReason);
  assert.equal(s.capture.coverageGap, true);
});

test("agent preserves preimages through git add and refuses to invent absence after an earlier deletion", async (t) => {
  const s = await setup(t, { untrackedFiles: "agent" });
  await write(s.root, "untracked", "user");
  await s.before();
  await s.capture.observeToolPath(path.join(s.root, "untracked"));
  await write(s.root, "untracked", "staged");
  await git(s.root, "add", "--", "untracked");
  const turn = await s.finish();
  assert.ok(turn, s.capture.failureReason);
  assert.equal(s.store.blobs.get(turn.projects[0].files[0].before!.sha256)?.toString(), "user");
  await write(s.root, "already-here", "user");
  await s.before();
  const abs = path.join(s.root, "already-here");
  await fs.unlink(abs);
  await s.capture.observeToolPath(abs);
  await write(s.root, "already-here", "new");
  assert.equal(await s.finish(), null);
  assert.match(s.capture.failureReason!, /Cannot prove path was absent/);
});

test("agent targets use the selected innermost worktree and reject unknown repositories and symlink ancestors", async (t) => {
  const s = await setup(t, { untrackedFiles: "agent" }, nested);
  const child = path.join(s.root, "parent/child");
  await s.before();
  await s.capture.observeToolPath(path.join(child, "new"));
  await write(child, "new", "selected");
  const turn = await s.finish();
  assert.ok(turn, s.capture.failureReason);
  assert.deepEqual(turn.projects.map((p) => [p.project, p.files[0].path]), [["parent/child", "new"]]);
  await fs.mkdir(path.join(child, "unknown"));
  await git(path.join(child, "unknown"), "init", "-q");
  await fs.symlink(s.root, path.join(child, "link"));
  for (const dir of ["unknown", "link"]) {
    await s.before();
    await s.capture.observeToolPath(path.join(child, dir, "new"));
    assert.equal(await s.finish(), null);
    assert.match(s.capture.failureReason!, /embedded repository|Symlink ancestor/);
  }
});

test("agent cannot cross a filtered child boundary or read a target after it becomes ignored", async (t) => {
  const s = await setup(t, { untrackedFiles: "agent", projects: ["parent"] }, nested);
  const parent = path.join(s.root, "parent");
  await write(parent, "child/hidden", "outside");
  await s.before();
  await s.capture.observeToolPath(path.join(parent, "child/hidden"));
  await write(parent, "child/hidden", "changed");
  assert.equal(await s.finish(), null);
  assert.ok(!s.capture.failed, s.capture.failureReason);
  assert.equal(s.store.blobs.size, 0);
  await write(parent, "visible", "before");
  await s.before();
  await s.capture.observeToolPath(path.join(parent, "visible"));
  await write(parent, ".git/info/exclude", "visible\n");
  await write(parent, "visible", "secret");
  assert.equal(await s.finish(), null);
  assert.match(s.capture.failureReason!, /no longer visible/);
  assert.ok(!s.store.blobs.has(sha256("secret")));
});

for (const policy of ["no", "agent", "normal", "all"] as const) {
  test(`staged deletion does not authorize reading the ignored replacement: ${policy}`, async (t) => {
    const s = await setup(t, { untrackedFiles: policy });
    await git(s.root, "rm", "--cached", "--", "a.c");
    await fs.appendFile(path.join(s.root, ".git/info/exclude"), "a.c\n");
    await write(s.root, "a.c", "private replacement");
    await s.before();
    await s.finish();
    assert.ok(s.capture.failed || s.capture.coverageGap, "a content gap cannot be an empty turn");
    assert.equal(s.store.blobs.size, 0);
  });
}

test("a path that leaves the index during a turn must be authorized again at settlement", async (t) => {
  const s = await setup(t, { untrackedFiles: "all" });
  await fs.appendFile(path.join(s.root, ".git/info/exclude"), "a.c\n");
  await write(s.root, "a.c", "tracked despite ignore rule");
  await s.before();
  assert.ok(s.store.blobs.has(sha256("tracked despite ignore rule")));
  await git(s.root, "rm", "-f", "--cached", "--", "a.c");
  await write(s.root, "a.c", "no longer tracked");
  assert.equal(await s.finish(), null);
  assert.ok(s.capture.failed || s.capture.coverageGap);
  assert.ok(!s.store.blobs.has(sha256("no longer tracked")));
});

test("an excluded but visible replacement of a staged deletion is not an authorized snapshot", async (t) => {
  const s = await setup(t, { untrackedFiles: "no" });
  await git(s.root, "rm", "--cached", "--", "a.c");
  await write(s.root, "a.c", "excluded");
  await s.before();
  await s.finish();
  assert.equal(s.store.blobs.size, 0);
  assert.ok(s.capture.failed || s.capture.coverageGap);
});

test("no detects metadata changes without reading excluded payloads, ignores ignored files and resets per turn", async (t) => {
  const s = await setup(t, { untrackedFiles: "no" });
  await write(s.root, "existing", "user");
  await s.before();
  await write(s.root, "existing", "changed");
  assert.equal(await s.finish(), null);
  assert.equal(s.capture.coverageGap, true);
  await s.before();
  await write(s.root, "out/ignored", "ignored");
  assert.equal(await s.finish(), null);
  assert.equal(s.capture.coverageGap, false);
  await s.before();
  await write(s.root, "newdir/created", "unrecorded");
  assert.equal(await s.finish(), null);
  assert.ok(!s.capture.failed, s.capture.failureReason);
  assert.equal(s.capture.coverageGap, true);
  await s.before();
  assert.equal(s.capture.coverageGap, false);
  assert.equal(await s.finish(), null);
  assert.equal(s.capture.coverageGap, false);
  assert.equal(s.store.blobs.size, 0);
});

test("no compares exact names, never snapshots excluded contents, and fails closed on overflow", async (t) => {
  const s = await setup(t, { untrackedFiles: "no", maxPathsPerTurn: 2, maxFileBytes: 8 });
  await write(s.root, "existing/old", "secret".repeat(100));
  await s.before();
  const target = path.join(s.root, "existing/new");
  const call = { tool: "write" as const, id: "excluded" };
  await s.capture.observeToolPath(target, call);
  await write(s.root, "existing/new", "private".repeat(100));
  await s.capture.observeToolResult(target, call, false);
  assert.equal(await s.finish(), null);
  assert.equal(s.capture.coverageGap, true);
  assert.equal(s.capture.failed, false);
  await s.before();
  await fs.unlink(path.join(s.root, "existing/new"));
  assert.equal(await s.finish(), null);
  assert.equal(s.capture.coverageGap, true);
  await s.before();
  await write(s.root, "existing/a", "ignored by policy");
  await write(s.root, "existing/b", "ignored by policy");
  assert.equal(await s.finish(), null);
  assert.match(s.capture.failureReason!, /maxPathsPerTurn/);
  assert.equal(s.store.blobs.size, 0);
});

test("raw CRLF/attribute-sensitive bytes and noncanonical modes are not replaced by Git's canonical representation", async (t) => {
  const s = await setup(t);
  await write(s.root, ".gitattributes", "*.txt text eol=crlf\n");
  await write(s.root, "f.txt", "old\r\n");
  await git(s.root, "add", "-A");
  await git(s.root, "commit", "-qm", "attributes");
  await fs.chmod(path.join(s.root, "a.c"), 0o600);
  await s.before();
  assert.ok(!s.capture.failed, s.capture.failureReason);
  await write(s.root, "f.txt", "old\n"); // normalized Git blob is still identical
  await fs.rm(path.join(s.root, "a.c"));
  const record = await s.finish();
  assert.ok(record, s.capture.failureReason);
  const f = record.projects[0].files.find((x) => x.path === "f.txt")!;
  assert.equal(f.beforeSource, "snapshot");
  assert.equal(s.store.blobs.get(f.before!.sha256)?.toString(), "old\r\n");
  assert.equal(record.projects[0].files.find((x) => x.path === "a.c")?.modeBefore, 0o600);
});

test("worktree-only changes hidden by a clean filter still use raw before/after bytes", { skip: process.platform === "win32" }, async (t) => {
  const s = await setup(t);
  await git(s.root, "config", "filter.dropdigits.clean", "tr -d 0-9");
  await write(s.root, ".gitattributes", "id filter=dropdigits\n");
  await write(s.root, "id", "value1\n");
  await git(s.root, "add", "-A");
  await git(s.root, "commit", "-qm", "filtered blob");
  await s.before();
  await write(s.root, "id", "value2\n");
  const [f] = (await s.finish())!.projects[0].files;
  assert.equal(f.beforeSource, "snapshot");
  assert.equal(s.store.blobs.get(f.before!.sha256)?.toString(), "value1\n");
  assert.equal(s.store.blobs.get(f.after!.sha256)?.toString(), "value2\n");
});

test("a tracked file replaced by a FIFO is not absent and never requires a blocking content open", { skip: process.platform === "win32" }, async (t) => {
  const s = await setup(t);
  await s.before();
  const abs = path.join(s.root, "a.c");
  await fs.unlink(abs);
  execFileSync("mkfifo", [abs]);
  assert.equal(await s.finish(), null);
  assert.match(s.capture.failureReason!, /special|unsupported/i);
});

test("previously ignored content cannot be mislabeled absent after ignore rules change", async (t) => {
  const s = await setup(t);
  const excludes = path.join(s.root, ".git/info/exclude");
  await fs.writeFile(excludes, "user-private\n");
  await write(s.root, "user-private", "already existed");
  await s.before();
  await fs.writeFile(excludes, "");
  assert.equal(await s.finish(), null);
  assert.match(s.capture.failureReason!, /pre-turn ignored/);
});

test("corrupt actual Git index fails observation instead of yielding an empty turn", async (t) => {
  const s = await setup(t);
  await s.before();
  await fs.writeFile(path.join(s.root, ".git/index"), "bad-index");
  assert.equal(await s.finish(), null);
  assert.match(s.capture.failureReason!, /index/i);
  assert.ok(s.warnings.length);
});

test("many small tracked files use batched attribute checks, size queries and blob payloads", async (t) => {
  const s = await setup(t);
  for (let i = 0; i < 48; i++) await write(s.root, `file-${i}`, `old ${i}`);
  await git(s.root, "add", "-A");
  await git(s.root, "commit", "-qm", "many");
  await s.before();
  for (let i = 0; i < 48; i++) await write(s.root, `file-${i}`, `new ${i}`);
  assert.equal((await s.finish())?.projects[0].files.length, 48, s.capture.failureReason);
  for (const arg of ["check-attr", "--batch-check", "--batch"]) assert.equal(s.calls.filter((c) => c.args.includes(arg)).length, 1, arg);
});

test("root allowlist snapshots creation/deletion only, no Git commands against synthetic project", async (t) => {
  const s = await setup(t, { rootFiles: ["Readme.txt", "nested/target"] }, { projects: ["app/core"] });
  await s.before();
  await fs.rm(path.join(s.root, "Readme.txt"));
  await write(s.root, "nested/target", "new");
  await write(s.root, "extra", "ignored");
  const record = await s.finish();
  assert.ok(record, s.capture.failureReason);
  assert.deepEqual(record.projects.map((p) => p.project), [""]);
  const [r] = record.projects;
  assert.deepEqual(r.files.map((f) => [f.path, !!f.before, !!f.after]), [["Readme.txt", true, false], ["nested/target", false, true]]);
  assert.ok(!r.headMoved && !r.stagingChanged && !r.commitsCreated && !r.stashChanged && !r.indexBefore);
  assert.ok(s.calls.every((c) => c.cwd !== s.root));
  await s.before();
  await fs.rename(path.join(s.root, "nested"), path.join(s.root, "elsewhere"));
  await fs.symlink(path.join(s.root, "elsewhere"), path.join(s.root, "nested"));
  assert.equal(await s.finish(), null);
  assert.match(s.capture.failureReason!, /Symlink ancestor/);
});

test("pure stash/rebase diagnostics do not publish; special files/conflicted representation do not become absent", async (t) => {
  const s = await setup(t);
  await fs.writeFile(path.join(s.root, ".git/REBASE_HEAD"), await git(s.root, "rev-parse", "HEAD"));
  await s.before();
  await git(s.root, "update-ref", "refs/stash", "HEAD");
  assert.equal(await s.finish(), null);
  assert.equal(s.capture.failed, false);
  await s.before();
  await fs.rm(path.join(s.root, "a.c"));
  await fs.mkdir(path.join(s.root, "a.c"));
  assert.equal(await s.finish(), null);
  assert.match(s.capture.failureReason!, /directory|special/);
});
