import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { Store } from "../src/store.ts";

// Independent Node runtimes, not mock PIDs or two Store instances sharing JS globals.
// Fault hooks only target a unique temporary state directory belonging to this test.
const moduleUrl = new URL("../src/store.ts", import.meta.url).href;
const program = `
import { Store } from ${JSON.stringify(moduleUrl)};
import { promises as fs } from 'node:fs';
import path from 'node:path';
const [root, session, limit] = process.argv.slice(1);
const state = path.join(root, 'state');
const s = new Store(state, session, { workspaceRoot: root, maxStoreBytes: Number(limit) });
let unlock, holding;
async function command(cmd, arg) {
  switch (cmd) {
    case 'open': return s.openSession();
    case 'close': return s.close();
    case 'put': return s.putBlob(Buffer.from(arg));
    case 'gc': return s.collectGarbage();
    case 'prune': return s.cleanupOldSessions(1);
    case 'resume': return s.resumeCleanup();
    case 'recover': return s.recoverSessionLease();
    case 'write': return s.withWorkspaceWrite(async () => s.withWorkspaceWrite(async () => 'ok'));
    case 'hold': {
      let enter;
      const entered = new Promise(r => { enter = r; });
      const gate = new Promise(r => { unlock = r; });
      holding = s.withWorkspaceWrite(async () => { enter(); await gate; });
      return Promise.race([holding, entered]);
    }
    case 'release': unlock(); return holding;
    case 'crash-blob': {
      const rename = fs.rename.bind(fs);
      fs.rename = async (from, to) => {
        if (path.dirname(path.dirname(to)) === path.join(state, 'objects')) process.exit(38);
        return rename(from, to);
      };
      return s.putBlob(Buffer.from(arg));
    }
    case 'crash-prune': {
      const rm = fs.rm.bind(fs);
      fs.rm = async (f, opts) => {
        if (path.dirname(f) === state && path.basename(f).startsWith('.pruning-')) process.exit(37);
        return rm(f, opts);
      };
      return s.cleanupOldSessions(1);
    }
    default: throw new Error('unknown child command');
  }
}
process.on('message', async ({ id, cmd, arg }) => {
  try { process.send({ id, value: await command(cmd, arg) }); }
  catch (e) { process.send({ id, error: String(e.message) }); }
});`;

function worker(root: string, session: string, limit: number) {
  const child = spawn(process.execPath, ["--input-type=module", "--eval", program, root, session, String(limit)],
    { cwd: root, stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let id = 0, stderr = "";
  child.stderr!.on("data", b => { stderr += b; });
  const calls = new Map<number, { ok(v: unknown): void; fail(e: Error): void }>();
  const exited = new Promise<number | null>((resolve) => child.once("exit", (code, sig) => {
    for (const c of calls.values()) c.fail(new Error(`child exit ${code ?? sig}: ${stderr}`));
    calls.clear(); resolve(code);
  }));
  child.on("message", (m) => {
    const msg = m as { id: number; error?: string; value: unknown };
    const cb = calls.get(msg.id); if (!cb) return;
    calls.delete(msg.id);
    if (msg.error) cb.fail(new Error(msg.error)); else cb.ok(msg.value);
  });
  return {
    exited,
    call(cmd: string, arg?: string) {
      return new Promise<unknown>((ok, fail) => {
        const n = ++id; calls.set(n, { ok, fail });
        child.send({ id: n, cmd, arg }, (e) => { if (e) { calls.delete(n); fail(e); } });
      });
    },
    async stop() { if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL"); await exited; },
  };
}
async function setup(t: TestContext, limit = 1024) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wsfp-process-"));
  const state = path.join(root, "state");
  const children: ReturnType<typeof worker>[] = [];
  const child = (id: string) => { const c = worker(root, id, limit); children.push(c); return c; };
  t.after(async () => { await Promise.all(children.map(c => c.stop())); await fs.rm(root, { recursive: true, force: true }); });
  return { root, state, child, admin: (s = "offline") => new Store(state, s, { workspaceRoot: root, maxStoreBytes: limit }) };
}

test("processes: live/dangling/unmanaged leases never reclaimed by age, overlapping Git/file writers fail closed", { timeout: 15000 }, async (t) => {
  const { state, child, admin } = await setup(t);
  const a = child("a"), b = child("b"), duplicate = child("a");
  await Promise.all([a.call("open"), b.call("open")]);
  await assert.rejects(duplicate.call("open"), /lease active/);
  await assert.rejects(duplicate.call("recover"), /lock busy/);
  await a.call("hold"); await assert.rejects(b.call("write"), /lock busy/);
  await assert.rejects(b.call("prune"), /lock busy/); await a.call("release");
  const dir = path.join(state, "sessions", "a"); const old = new Date(1);
  await fs.utimes(dir, old, old); await fs.utimes(path.join(dir, "started-at"), old, old);
  const legacy = path.join(state, "sessions", "legacy"); await fs.mkdir(legacy, { mode: 0o700 });
  assert.deepEqual(await b.call("prune"), []); await fs.stat(dir); await fs.stat(legacy);
  await a.call("hold"); await a.stop(); // abrupt process death releases kernel workspace lock, NOT unpublished references
  assert.equal(await b.call("write"), "ok"); await assert.rejects(duplicate.call("open"), /interrupted/);
  assert.deepEqual(await b.call("prune"), []);
  await duplicate.call("recover"); await duplicate.call("open"); await duplicate.call("close");
  assert.deepEqual(await b.call("prune"), ["a"]); await fs.stat(legacy);
  await b.call("close"); await assert.rejects(admin().collectGarbage(), /unmanaged session/);
});

test("processes: conflicting distinct puts share one quota; dedup and GC do not lose unpublished refs", { timeout: 15000 }, async (t) => {
  const { child } = await setup(t, 8); const a = child("a"), b = child("b"), offline = child("admin");
  await Promise.all([a.call("open"), b.call("open")]);
  const writes = await Promise.allSettled([a.call("put", "aaaaa"), b.call("put", "bbbbb")]);
  assert.equal(writes.filter(x => x.status === "fulfilled").length, 1);
  const refused = writes.find(x => x.status === "rejected")!; assert.match(String(refused.reason), /quota exceeded/);
  const data = writes[0].status === "fulfilled" ? "aaaaa" : "bbbbb";
  assert.deepEqual(await a.call("put", data), await b.call("put", data));
  await a.call("close"); await assert.rejects(offline.call("gc"), /refusing GC/);
  await b.call("close"); assert.deepEqual(await offline.call("gc"), { removed: 1, bytes: 5 });
  await a.call("open"); await a.call("put", "12345678"); await a.call("close");
});

test("crash after reservation / before object publication: quota never undercounts; explicit GC recovers", { timeout: 15000 }, async (t) => {
  const { child, admin } = await setup(t, 5); const writer = child("writer"), other = child("other");
  await writer.call("open"); await assert.rejects(writer.call("crash-blob", "12345"), /child exit 38/);
  await other.call("open"); await assert.rejects(other.call("put", "!") , /quota exceeded/); await other.call("close");
  await assert.rejects(admin().collectGarbage(), /refusing GC/);
  await admin("writer").recoverSessionLease(); assert.deepEqual(await other.call("gc"), { removed: 1, bytes: 5 });
  await other.call("open"); await other.call("put", "again"); await other.call("close");
});

test("crash after prune detach: recover only the recorded inode, not a reopened session of the same name", { timeout: 15000 }, async (t) => {
  const { state, child, admin } = await setup(t); const old = child("old"), cleaner = child("cleaner");
  await old.call("open"); await old.call("put", "orphan"); await old.call("close"); await cleaner.call("open");
  await assert.rejects(cleaner.call("crash-prune"), /child exit 37/);
  await assert.rejects(admin().collectGarbage(), /Interrupted session cleanup/);
  await old.call("open"); await old.call("resume"); assert.equal(await old.call("write"), "ok"); await old.call("close");
  assert.equal((await fs.readdir(state)).some(n => n.startsWith(".pruning-")), false);
  await admin("cleaner").recoverSessionLease(); assert.deepEqual(await admin().collectGarbage(), { removed: 1, bytes: 6 });
});
