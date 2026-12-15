import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { git, makeNonGit, makePlainGit, tmpDir, write } from "./helpers/fixture.ts";
import { GitError, GitRunner, parseIndexEntries, parseStatusPorcelain } from "../src/git.ts";

test("parseStatusPorcelain 解析 v1 -z（含重命名与冲突）", () => {
  const buf = Buffer.from(" M a.c\x00?? new.c\x00R  b.c\x00a.c\x00UU c.c\x00 D d.c\x00MM e.c\x00", "utf8");
  const e = parseStatusPorcelain(buf);
  assert.deepEqual(
    e.map((x) => [x.x, x.y, x.path, x.origPath ?? null]),
    [
      [" ", "M", "a.c", null],
      ["?", "?", "new.c", null],
      ["R", " ", "b.c", "a.c"],
      ["U", "U", "c.c", null],
      [" ", "D", "d.c", null],
      ["M", "M", "e.c", null],
    ],
  );
  assert.equal(e[1].untracked, true);
  assert.equal(e[3].unmerged, true);
  assert.equal(e[5].unmerged, false);
});

test("parseIndexEntries 解析 ls-files -s -z", () => {
  const buf = Buffer.from("100644 2ea9f644ab401c31430ccce783851297da2ccf56 0\ta.c\x00120000 2ea9f644ab401c31430ccce783851297da2ccf56 1\tb.c\x00", "utf8");
  const e = parseIndexEntries(buf);
  assert.deepEqual(e, [
    { mode: "100644", sha: "2ea9f644ab401c31430ccce783851297da2ccf56", stage: 0, path: "a.c" },
    { mode: "120000", sha: "2ea9f644ab401c31430ccce783851297da2ccf56", stage: 1, path: "b.c" },
  ]);
});

test("malformed/truncated Git data is not a clean index/status", () => {
  assert.throws(() => parseStatusPorcelain(Buffer.from("R  dest\0")), /rename/i);
  assert.throws(() => parseStatusPorcelain(Buffer.from("?? new")), /truncated/i);
  assert.throws(() => parseStatusPorcelain(Buffer.from([63, 63, 32, 255, 0])));
  assert.throws(() => parseIndexEntries(Buffer.from("garbage\0")), /index/i);
  assert.throws(() => parseIndexEntries(Buffer.from("100644 nope 0\tfile\0")), /index/i);
});

test("runner enforces combined/per-call output bounds and tolerates early stdin close", async () => {
  const root = await tmpDir("wsfp-git-io");
  try {
    const g = new GitRunner();
    g.configure(5000, 2, 5);
    await assert.rejects(g.run(root, ["--version"], { maxBufferBytes: 4096 }), /maxGitOutputBytes/);
    g.configure(5000, 2);
    await assert.rejects(g.run(root, ["--version"], { maxBufferBytes: 3 }), /maxBufferBytes/);
    if (process.platform !== "win32") {
      await assert.rejects(g.run(root, ["-c", "alias.both=!printf 1234 && printf 5678 >&2", "both"], { maxBufferBytes: 7 }), /maxBufferBytes/);
    }
    const early = await g.run(root, ["--definitely-not-an-option"], { input: Buffer.alloc(2 * 1024 * 1024) });
    assert.notEqual(early.code, 0);
    assert.equal((await g.run(root, ["--version"])).code, 0);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("fork cancellation drops queued requests and kills only its own active command", { skip: process.platform === "win32" }, async () => {
  const root = await tmpDir("wsfp-git-cancel");
  const g = new GitRunner(5000, 1), owner = new AbortController(), queued = new AbortController();
  try {
    const active = g.fork(owner.signal).run(root, ["-c", "alias.wait=!sleep 20", "wait"]);
    const lost = g.fork(queued.signal).run(root, ["--version"]);
    const unrelated = g.run(root, ["--version"]); // must eventually get the shared slot
    queued.abort(new Error("queued only"));
    await assert.rejects(lost, /queued only/);
    owner.abort(new Error("running only"));
    await assert.rejects(active, /running only/);
    assert.equal((await unrelated).code, 0);
  } finally { owner.abort(); queued.abort(); await fs.rm(root, { recursive: true, force: true }); }
});

test("真实仓库：status / index / head 只读查询", async () => {
  const { root } = await makePlainGit();
  await write(root, "a.c", "changed\n");
  await write(root, "n.c", "n\n");
  const g = new GitRunner(20000);
  const st = await g.statusPorcelain(root);
  assert.deepEqual(
    st.map((e) => [e.x, e.y, e.path]).sort(),
    [
      [" ", "M", "a.c"],
      ["?", "?", "n.c"],
    ]
  );
  const idx = parseIndexEntries(await g.indexRaw(root));
  assert.deepEqual(idx.map((e) => e.path).sort(), [".gitignore", "a.c"]);
  const head = await g.headInfo(root);
  assert.equal(head.ref, "master");
  assert.match(head.sha!, /^[0-9a-f]{40}$/);
  assert.equal(await g.catFileExists(root, head.sha!), true);
  assert.equal((await g.catFile(root, `${head.sha}:a.c`))!.toString("utf8"), "int a;\n");
  assert.equal(await g.isAncestor(root, head.sha!, head.sha!), true);
  assert.equal(await g.revVerify(root, "refs/stash"), null);
  assert.deepEqual(await g.inProgress(root), []);
  // With optional locks disabled, status must not refresh the index on disk.
  const idx1 = await fs.stat(path.join(root, ".git", "index"));
  await g.statusPorcelain(root);
  const idx2 = await fs.stat(path.join(root, ".git", "index"));
  assert.equal(idx1.mtimeMs, idx2.mtimeMs);
  await fs.rm(root, { recursive: true, force: true });
});

test("objectFormat/nullOid 支持 SHA-1 与 SHA-256", async () => {
  const sha1 = await makePlainGit();
  const sha256 = await tmpDir("wsfp-git-sha256");
  const g = new GitRunner(20000);
  try {
    assert.equal(await g.objectFormat(sha1.root), "sha1");
    assert.equal(await g.nullOid(sha1.root), "0".repeat(40));

    await git(sha256, "init", "-q", "--object-format=sha256");
    await write(sha256, "a.c", "sha256\n");
    await git(sha256, "add", "a.c");
    await git(sha256, "commit", "-qm", "init");
    assert.equal(await g.objectFormat(sha256), "sha256");
    assert.equal(await g.nullOid(sha256), "0".repeat(64));
    assert.match((await g.headInfo(sha256)).sha!, /^[0-9a-f]{64}$/);
  } finally {
    await fs.rm(sha1.root, { recursive: true, force: true });
    await fs.rm(sha256, { recursive: true, force: true });
  }
});

test("revListExcluding 只返回已有分支之后的新提交，新增查询失败闭合", async () => {
  const { root } = await makePlainGit();
  const g = new GitRunner(20000);
  try {
    const base = (await git(root, "rev-parse", "HEAD")).trim();
    assert.deepEqual((await g.diffRootNameOnly(root, base)).sort(), [".gitignore", "a.c"]);
    await git(root, "branch", "existing", base);

    await write(root, "b.c", "b\n");
    await git(root, "add", "b.c");
    await git(root, "commit", "-qm", "new 1");
    const first = (await git(root, "rev-parse", "HEAD")).trim();
    await write(root, "c.c", "c\n");
    await git(root, "add", "c.c");
    await git(root, "commit", "-qm", "new 2");
    const second = (await git(root, "rev-parse", "HEAD")).trim();

    assert.deepEqual(await g.revListExcluding(root, second, [base]), [second, first]);
    assert.equal(await g.revListExcluding(root, second, [base], { count: true }), 2);
    assert.deepEqual(await g.revListExcluding(root, second, [base], { merges: true }), []);
    assert.equal(await g.isAncestor(root, second, base), false);

    const heads = await g.localHeads(root);
    assert.equal(heads.get("refs/heads/existing"), base);
    assert.equal(heads.get("refs/heads/master"), second);
    await git(root, "update-ref", "refs/remotes/origin/existing", base);
    assert.deepEqual(await g.remoteBranchesContaining(root, base), ["origin/existing"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Git 查询错误不伪装为空结果，正常缺失仍返回 null/false", async () => {
  const { root } = await makePlainGit();
  const nonGit = await makeNonGit();
  const g = new GitRunner(20000);
  const missing = "0".repeat(40);
  try {
    const head = (await git(root, "rev-parse", "HEAD")).trim();
    await assert.rejects(g.diffNameOnly(root, missing, head), GitError);
    await assert.rejects(g.revListCount(root, missing), GitError);
    await assert.rejects(g.mergeCommitsCount(root, missing), GitError);
    await assert.rejects(g.revListNotRemotes(root, missing), GitError);
    await assert.rejects(g.revListExcluding(root, missing, []), GitError);
    await assert.rejects(g.diffRootNameOnly(root, missing), GitError);
    await assert.rejects(g.remoteBranchesContaining(root, missing), GitError);
    await assert.rejects(g.localHeads(nonGit.root), GitError);
    await assert.rejects(g.catFile(root, missing), GitError);
    await assert.rejects(g.isAncestor(root, missing, head), GitError);
    await assert.rejects(g.branchExists(nonGit.root, "master"), GitError);
    await assert.rejects(g.revVerify(nonGit.root, "HEAD"), GitError);
    assert.equal(await g.branchExists(root, "missing"), false);
    assert.equal(await g.revVerify(root, "refs/heads/missing"), null);
    assert.equal(await g.topLevel(nonGit.root), null);
    assert.equal(await g.isInsideWorkTree(nonGit.root), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(nonGit.root, { recursive: true, force: true });
  }
});

test("unborn HEAD 与 detached HEAD", async () => {
  const { root } = await makePlainGit();
  const g = new GitRunner(20000);
  await g.run(root, ["checkout", "-q", "--detach", "HEAD"]);
  const h = await g.headInfo(root);
  assert.equal(h.ref, "HEAD");
  assert.ok(h.sha);
  const bare = await makePlainGit();
  await fs.rm(path.join(bare.root, ".git"), { recursive: true, force: true });
  await fs.mkdir(path.join(bare.root, ".git"));
  await g.run(bare.root, ["init", "-q"]);
  const unborn = await g.headInfo(bare.root);
  assert.equal(unborn.sha, null);
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(bare.root, { recursive: true, force: true });
});
