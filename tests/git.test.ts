import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { makePlainGit, write } from "./helpers/fixture.ts";
import { GitRunner, parseIndexEntries, parseStatusPorcelain } from "../src/git.ts";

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
  const buf = Buffer.from("100644 2ea9f644ab401c31430ccce783851297da2ccf56 0\ta.c\x00120755 aaa 1\tb.c\x00", "utf8");
  const e = parseIndexEntries(buf);
  assert.deepEqual(e, [
    { mode: "100644", sha: "2ea9f644ab401c31430ccce783851297da2ccf56", stage: 0, path: "a.c" },
    { mode: "120755", sha: "aaa", stage: 1, path: "b.c" },
  ]);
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
  // status 不改写 index（optionalLocks=false）
  const idx1 = await fs.stat(path.join(root, ".git", "index"));
  await g.statusPorcelain(root);
  const idx2 = await fs.stat(path.join(root, ".git", "index"));
  assert.equal(idx1.mtimeMs, idx2.mtimeMs);
  await fs.rm(root, { recursive: true, force: true });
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
