import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { assertNoPendingGitIntent, planCheckoutBefore, planRestoreIndex, planUndoCommit, rescueSnapshot, withGitCompound } from "../src/git-actions.ts";
import { sha256 } from "../src/util.ts";
import { createHarness } from "./helpers/harness.ts";
import { git, makePlainGit, write } from "./helpers/fixture.ts";

/** Keep the host, real private store and real git repo isolated. No user repo/config or network. */
async function committed(t: TestContext) {
  const { root } = await makePlainGit();
  const h = await createHarness({ cwd: root, hasUI: true, settings: { treeRestore: true, gitActions: true } });
  t.after(async () => { await h.fire("session_shutdown", {}); await fs.rm(root, { recursive: true, force: true }); });
  await h.runTurn("commit", async () => {
    await write(root, "a.c", "agent\n"); await git(root, "add", "a.c"); await git(root, "commit", "-qm", "agent");
  });
  const st = h.state()!, deps = { git: st.git!, store: st.store! }, project = st.scope!.projects[0], pt = st.turns[0].projects[0];
  return { root, h, deps, project, pt, marker: path.join(deps.store.stateDir, "git-intent.json") };
}

test("intent with confirmed before/after exists before the command; an interrupted command is never replayed", async (t) => {
  const { root, deps, pt, project, marker } = await committed(t);
  const checked = deps.git.checked.bind(deps.git); let called = 0;
  t.mock.method(deps.git, "checked", async (...args: Parameters<typeof checked>) => {
    if (args[1][0] !== "reset") return checked(...args);
    const intent = JSON.parse(await fs.readFile(marker, "utf8"));
    assert.equal(intent.intents[0].before.head.sha, pt.headAfter.sha);
    assert.equal(intent.intents[0].after.head.sha, pt.resetTarget);
    assert.equal(intent.intents[0].after.indexFp, pt.indexAfterFp);
    assert.equal(await deps.store.readJournal(), null);
    called++; throw new Error("injected command interruption");
  });
  const reset = planUndoCommit(deps, project, pt);
  assert.equal((await reset.run()).status, "failed"); assert.equal(called, 1);
  const before = await fs.readFile(marker);
  await assert.rejects(assertNoPendingGitIntent(deps.store), /人工核验|Pending Git/);
  await assert.rejects(reset.run()); assert.equal(called, 1); assert.deepEqual(await fs.readFile(marker), before);
  assert.equal((await git(root, "rev-parse", "HEAD")).trim(), pt.headAfter.sha);
});

test("a successful Git step is still pending if the following file/compound phase fails", async (t) => {
  const { root, deps, pt, project, marker, h } = await committed(t);
  const ok = await withGitCompound(deps.store, "recorded-turn", async () => {
    const reset = await planUndoCommit(deps, project, pt).run(); assert.equal(reset.status, "done", reset.message);
    assert.equal(JSON.parse(await fs.readFile(marker, "utf8")).turnId, "recorded-turn");
    return false;
  });
  assert.equal(ok, false); assert.equal((await git(root, "rev-parse", "HEAD")).trim(), pt.resetTarget);
  await assert.rejects(assertNoPendingGitIntent(deps.store));
  h.choices = ["仅文件"]; await h.command("undo", "--files-only");
  assert.equal(await fs.readFile(path.join(root, "a.c"), "utf8"), "agent\n"); assert.equal(h.state()!.redo.length, 0);
});

test("damaged Git intent blocks Git AND file commands without changing either journal", async (t) => {
  const { deps, h, root, marker } = await committed(t);
  await fs.writeFile(marker, "{", { mode: 0o600 });
  await assert.rejects(assertNoPendingGitIntent(deps.store));
  await h.command("undo", "--files-only");
  assert.equal(await fs.readFile(marker, "utf8"), "{"); assert.equal(await deps.store.readJournal(), null);
  assert.equal(await fs.readFile(path.join(root, "a.c"), "utf8"), "agent\n");
});

test("a recorded same-branch HEAD move with no proven new commits is not silently treated as a no-op", async (t) => {
  const { deps, project, pt } = await committed(t);
  const unproven = { ...pt, createdCommitShas: [], commitsCreated: 0, resetTarget: null };
  const plan = planUndoCommit(deps, project, unproven);
  assert.ok(plan.applicable); assert.equal(plan.ok, false); assert.equal((await plan.run()).status, "refused");
  await assertNoPendingGitIntent(deps.store);
});

test("an observed index fingerprint or same-SHA different ref cannot authorize restore-index", async (t) => {
  const { root, deps, pt, project } = await committed(t);
  const plan = await planRestoreIndex(deps, project, pt); assert.ok(plan.ok, plan.message);
  await git(root, "checkout", "-qb", "same-tip");
  assert.equal((await plan.run()).status, "refused");
  await git(root, "checkout", "-q", pt.headAfter.ref);
  await write(root, "a.c", "user stage\n"); await git(root, "add", "a.c");
  const observed = sha256(await deps.git.indexRaw(root));
  assert.equal((await plan.run(observed)).status, "refused");
  assert.equal(sha256(await deps.git.indexRaw(root)), observed); await assertNoPendingGitIntent(deps.store);
});

test("an unverifiable candidate index never replaces the real index or reports success", async (t) => {
  const { root, deps, pt, project } = await committed(t);
  const original = await fs.readFile(path.join(root, ".git", "index"));
  const plan = await planRestoreIndex(deps, project, pt); assert.ok(plan.ok, plan.message);
  const checked = deps.git.checked.bind(deps.git); let verified = false;
  t.mock.method(deps.git, "checked", async (...args: Parameters<typeof checked>) => {
    const r = await checked(...args);
    if (args[1][0] === "ls-files" && args[2]?.env?.GIT_INDEX_FILE) {
      verified = true; return { ...r, stdout: Buffer.from("unverified candidate") };
    }
    return r;
  });
  assert.equal((await plan.run()).status, "failed"); assert.ok(verified);
  assert.deepEqual(await fs.readFile(path.join(root, ".git", "index")), original);
  await assert.rejects(fs.access(path.join(root, ".git", "index.lock"))); await assert.rejects(assertNoPendingGitIntent(deps.store));
});

test("unfinished Git process refuses before reset, even with a matching HEAD/index", async (t) => {
  const { root, deps, pt, project } = await committed(t);
  const plan = planUndoCommit(deps, project, pt);
  assert.equal(await plan.preflight(), null);
  // A stopped interactive operation may have no MERGE_HEAD/REBASE_HEAD yet.
  await fs.mkdir(path.join(root, ".git", "rebase-merge"));
  assert.equal((await plan.run()).status, "refused");
  assert.equal((await git(root, "rev-parse", "HEAD")).trim(), pt.headAfter.sha); await assertNoPendingGitIntent(deps.store);
});

test("clean checkouts revalidate source and target at run, not just at initial plan", async (t) => {
  const { root, h, deps, project } = await committed(t);
  await h.runTurn("switch", async () => { await git(root, "checkout", "-qb", "feature"); });
  const pt = h.state()!.turns.at(-1)!.projects[0];
  const plan = await planCheckoutBefore(deps, project, pt, undefined, "normal"); assert.ok(plan.ok, plan.message);
  await git(root, "checkout", "-qb", "third");
  assert.equal((await plan.run()).status, "refused"); assert.equal((await git(root, "branch", "--show-current")).trim(), "third");
  await git(root, "checkout", "-q", "feature");
  await git(root, "branch", "-d", pt.headBefore.ref);
  assert.equal((await plan.run()).status, "refused"); assert.equal((await git(root, "branch", "--show-current")).trim(), "feature");
  await assertNoPendingGitIntent(deps.store);
});

test("preflight reads no dirty payloads and bounds path count, aggregate bytes and subprocess index output", async (t) => {
  const { root, deps, project, marker } = await committed(t);
  await write(root, "a.c", "user dirty\n");
  await assert.rejects(rescueSnapshot(deps, [project], "normal"), /不干净|dirty/);
  assert.equal(await fs.readFile(path.join(root, "a.c"), "utf8"), "user dirty\n");
  await write(root, "a.c", "agent\n");
  const checked = deps.git.checked.bind(deps.git); let count = 4097, nameBytes = 1;
  t.mock.method(deps.git, "checked", async (...args: Parameters<typeof checked>) => {
    if (args[1][0] !== "ls-files") return checked(...args);
    assert.ok((args[2]?.maxBufferBytes ?? Infinity) <= 4 * 1024 * 1024);
    const rows = Array.from({ length: count }, (_, i) => `100644 ${"a".repeat(40)} 0\t${i}${"p".repeat(nameBytes)}\0`).join("");
    return { code: 0, stderr: Buffer.alloc(0), stdout: Buffer.from(rows) };
  });
  await assert.rejects(rescueSnapshot(deps, [project], "all"), /上限|limit/);
  count = 1; nameBytes = 60 * 1024;
  // Count alone would accept these; the aggregate byte ceiling must also stop the batch.
  // Simulate many small projects without creating any large working files.
  count = 64;
  await assert.rejects(rescueSnapshot(deps, Array(5).fill(project), "all"), /上限|limit/);
  await assert.rejects(fs.access(marker)); await assert.rejects(fs.access(path.join(deps.store.sessionDir, "rescue")));
});
