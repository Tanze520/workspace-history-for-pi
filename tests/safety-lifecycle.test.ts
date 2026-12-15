import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { makePlainGit, write } from "./helpers/fixture.ts";
import { createHarness, type Harness } from "./helpers/harness.ts";

async function begin(h: Harness, text: string, mutate?: () => Promise<void>) {
  await h.fire("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: text, images: [] });
  h.addUser(text);
  await h.fire("tool_call", { type: "tool_call", toolName: "bash" });
  if (mutate) await mutate();
  h.addAssistant();
}

test("agent_settled 与 shutdown 都等待最后一轮持久化", async () => {
  const { root } = await makePlainGit();
  try {
    const h = await createHarness({ cwd: root, hasUI: true });
    await begin(h, "edit", () => write(root, "a.c", "agent\n"));
    const store = h.state()!.store!;
    const original = store.appendTurn.bind(store);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const waiting = new Promise<void>((r) => { entered = r; });
    store.appendTurn = async (turn) => {
      entered();
      await gate;
      await original(turn);
    };
    const settled = h.fire("agent_settled", { type: "agent_settled", aborted: false });
    await waiting;
    let shutdownDone = false;
    const shutdown = h.fire("session_shutdown", {}).then(() => { shutdownDone = true; });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(shutdownDone, false);
    release();
    await Promise.all([settled, shutdown]);
    assert.equal(h.state(), undefined);
    assert.equal((await store.loadTurns()).length, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("快速第二轮会等待第一轮结算，finalLeaf 不串轮", async () => {
  const { root } = await makePlainGit();
  try {
    const h = await createHarness({ cwd: root, hasUI: true });
    await begin(h, "one", () => write(root, "a.c", "v1\n"));
    const store = h.state()!.store!;
    const original = store.appendTurn.bind(store);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const waiting = new Promise<void>((r) => { entered = r; });
    store.appendTurn = async (turn) => {
      entered();
      await gate;
      await original(turn);
    };
    const firstSettled = h.fire("agent_settled", { type: "agent_settled", aborted: false });
    await waiting;
    let secondBegan = false;
    const secondStarted = h.fire("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "two", images: [] }).then((result) => {
      secondBegan = true;
      return result;
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(secondBegan, false, "第二轮必须等第一轮完成");
    release();
    await Promise.all([firstSettled, secondStarted]);
    const secondUser = h.addUser("two");
    await h.fire("tool_call", { type: "tool_call", toolName: "bash" });
    await write(root, "a.c", "v2\n");
    h.addAssistant();
    await h.fire("agent_settled", { type: "agent_settled", aborted: false });
    const [t1, t2] = [...h.state()!.turns].sort((a, b) => a.seq - b.seq);
    assert.equal(h.branch(t1.finalLeafId).some((e) => e.id === secondUser.id), false);
    assert.notEqual(t1.finalLeafId, t2.finalLeafId);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("skill/template 展开后的 before_agent_start 正常捕获", async () => {
  const { root } = await makePlainGit();
  try {
    const h = await createHarness({ cwd: root });
    await h.fire("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: "expanded skill prompt", images: [] });
    h.addUser("/skill:demo");
    await h.fire("tool_call", { type: "tool_call", toolName: "bash" });
    await write(root, "a.c", "from skill\n");
    h.addAssistant();
    await h.fire("agent_settled", { type: "agent_settled", aborted: false });
    assert.equal(h.state()!.turns.length, 1);
    assert.equal(h.state()!.turns[0].prompt, "expanded skill prompt");
    assert.equal(h.state()!.turns[0].projects[0].files.length, 1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("RPC 无参数 /undo 默认仅文件，不导航", async () => {
  const { root } = await makePlainGit();
  try {
    const h = await createHarness({ cwd: root, hasUI: true });
    h.ctx.mode = "rpc";
    h.ctx.hasUI = true;
    await h.runTurn("rpc edit", () => write(root, "a.c", "changed\n"));
    const turn = h.state()!.turns[0];
    let selectCalls = 0;
    h.ctx.ui.select = async () => { selectCalls++; return undefined; };
    await h.command("undo");
    assert.equal(selectCalls, 0);
    assert.equal(await fs.readFile(path.join(root, "a.c"), "utf8"), "int a;\n");
    assert.equal(h.branch(h.leafId).some((e) => e.id === turn.userEntryId), true);
    assert.equal(h.editorText, undefined);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("运行途中从设置页关闭记录：当前未结算轮次不落盘", async () => {
  const { root } = await makePlainGit();
  try {
    const h = await createHarness({ cwd: root, hasUI: true });
    await begin(h, "active", () => write(root, "a.c", "changed\n"));
    const page = h.mountCustom();
    await h.command("workspace-history", "settings");
    page.input("\r"); // Stop recording before the active turn settles.
    assert.equal(h.state()!.enabled, false, "按键后立即生效，不等写入");
    let saved: Record<string, unknown> = {};
    for (let i = 0; i < 200 && saved.enabled !== false; i++) {
      saved = await fs.readFile(h.state()!.storage!.configPath, "utf8").then((text) => JSON.parse(text) as Record<string, unknown>, () => ({}));
      if (saved.enabled !== false) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await h.fire("agent_settled", { type: "agent_settled", aborted: false });
    await h.runtime.whenSettled(h.ctx);
    assert.equal(h.state()!.enabled, false);
    assert.equal(h.state()!.turns.length, 0);
    assert.equal(saved.enabled, false, "标记已写入");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("导航取消：文件不变，不登记 redo", async () => {
  const { root } = await makePlainGit();
  try {
    const h = await createHarness({ cwd: root, settings: { treeRestore: true } });
    await h.runTurn("edit", () => write(root, "a.c", "changed\n"));
    const turn = h.state()!.turns[0];
    h.ctx.navigateTree = async () => ({ cancelled: true });
    await h.command("undo", "--with-conversation");
    assert.equal(await fs.readFile(path.join(root, "a.c"), "utf8"), "changed\n");
    assert.equal(h.branch(h.leafId).some((e) => e.id === turn.userEntryId), true);
    assert.equal(h.state()!.redo.length, 0);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("redo 对话取消：文件不变，保留重试项", async () => {
  const { root } = await makePlainGit();
  try {
    const h = await createHarness({ cwd: root, settings: { treeRestore: true } });
    await h.runTurn("edit", () => write(root, "a.c", "changed\n"));
    await h.command("undo", "--with-conversation");
    h.ctx.navigateTree = async () => ({ cancelled: true });
    await h.command("redo");
    assert.equal(await fs.readFile(path.join(root, "a.c"), "utf8"), "int a;\n");
    assert.equal(h.state()!.redo.length, 1);
    assert.equal(h.state()!.redo[0].mode, "files+conv");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("RPC /diff 选择文件后通过通知输出补丁，不调用 custom", async () => {
  const { root } = await makePlainGit();
  try {
    const h = await createHarness({ cwd: root, hasUI: true });
    h.ctx.mode = "rpc";
    h.ctx.hasUI = true;
    await h.runTurn("edit", () => write(root, "a.c", "changed\n"));
    let customCalls = 0;
    h.ctx.ui.custom = async <T>() => { customCalls++; return undefined as T; };
    h.choices.push("1. a.c  [修改] (+1 -1) [来源未知]");
    await h.command("diff");
    assert.equal(customCalls, 0);
    assert.match(h.log.map((x) => x.message).join("\n"), /@@|\+changed/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
