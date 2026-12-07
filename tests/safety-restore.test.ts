import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { makePlainGit, write } from "./helpers/fixture.ts";
import { createHarness } from "./helpers/harness.ts";
import { applySteps, checkSteps, recoverJournal, stepsForTurn } from "../src/restore.ts";
import { sha256 } from "../src/util.ts";

test("applySteps 在内部预检后、首个写入前发现用户修改仍拒绝", async () => {
  const { root } = await makePlainGit();
  try {
    const h = await createHarness({ cwd: root });
    await h.runTurn("edit", () => write(root, "a.c", "agent\n"));
    const st = h.state()!;
    const steps = stepsForTurn(st.turns[0], "undo", st.scope!);
    const store = st.store!;
    const original = store.writeJournal.bind(store);
    let injected = false;
    store.writeJournal = async (journal) => {
      await original(journal);
      if (!injected) {
        injected = true;
        await write(root, "a.c", "user after preflight\n");
      }
    };
    await assert.rejects(applySteps(steps, st.scope!, store), /当前内容与记录不一致/);
    assert.equal(await fs.readFile(path.join(root, "a.c"), "utf8"), "user after preflight\n");
    assert.ok(await store.readJournal(), "冲突后保留 journal，不能假装完成");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("journal 遇到崩溃后的用户修改：拒绝续做且保留现场", async () => {
  const { root } = await makePlainGit();
  try {
    const h = await createHarness({ cwd: root });
    const st = h.state()!;
    const store = st.store!;
    await write(root, "a.c", "user after crash\n");
    const before = await store.putBlob(Buffer.from("before\n"));
    await store.writeJournal({
      version: 2,
      ops: [{
        project: ".",
        path: "a.c",
        abs: "",
        write: before,
        type: "file",
        mode: 0o644,
        expected: { sha256: sha256(Buffer.from("agent\n")), type: "file", mode: 0o644 },
      }],
      done: 0,
    });
    await assert.rejects(recoverJournal(store, st.scope!), /记录不一致/);
    assert.equal(await fs.readFile(path.join(root, "a.c"), "utf8"), "user after crash\n");
    assert.ok(await store.readJournal());
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("journal 重绑定 scope 后拒绝符号链接父目录，不写到项目外", async () => {
  const { root } = await makePlainGit();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "wsfp-outside-"));
  try {
    const h = await createHarness({ cwd: root });
    const st = h.state()!;
    const store = st.store!;
    const outsideTarget = path.join(outside, "victim.txt");
    await fs.writeFile(outsideTarget, "outside user\n");
    await fs.symlink(outside, path.join(root, "linked-dir"));
    const ref = await store.putBlob(Buffer.from("history\n"));
    await store.writeJournal({
      version: 2,
      ops: [{
        project: ".",
        path: "linked-dir/victim.txt",
        abs: "",
        write: ref,
        type: "file",
        expected: { sha256: sha256(Buffer.from("outside user\n")), type: "file" },
      }],
      done: 0,
    });
    await assert.rejects(recoverJournal(store, st.scope!), /符号链接|路径不安全/);
    assert.equal(await fs.readFile(outsideTarget, "utf8"), "outside user\n");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  }
});

test("轮后 chmod 和 file→symlink 都是冲突，不被内容哈希掩盖", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX permission/type semantics");
  const { root } = await makePlainGit();
  try {
    const h = await createHarness({ cwd: root });
    await h.runTurn("edit", () => write(root, "a.c", "agent\n"));
    const st = h.state()!;
    const steps = stepsForTurn(st.turns[0], "undo", st.scope!);
    await fs.chmod(path.join(root, "a.c"), 0o755);
    const modeConflicts = await checkSteps(steps, st.scope!);
    assert.equal(modeConflicts.length, 1);
    assert.match(modeConflicts[0].reason, /类型或权限/);

    await fs.chmod(path.join(root, "a.c"), 0o644);
    const target = path.join(root, "target.txt");
    await fs.writeFile(target, "agent\n");
    await fs.rm(path.join(root, "a.c"));
    await fs.symlink("target.txt", path.join(root, "a.c"));
    const typeConflicts = await checkSteps(steps, st.scope!);
    assert.equal(typeConflicts.length, 1);
    assert.match(typeConflicts[0].reason, /类型或权限/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
