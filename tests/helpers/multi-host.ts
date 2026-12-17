import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { on } from "node:events";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { Reply } from "./multi-host-session.ts";

export const multiHostCases = ["concurrent session modes", "read then write", "read only", "open undo menu"] as const;
type Scenario = typeof multiHostCases[number];
type Mode = "direct" | "review" | "readonly";
type Host = (input: string, at?: Reply["at"]) => Promise<Reply>;

function spawnHost(manifest: string, cwd: string, env: NodeJS.ProcessEnv, name: string, tui: boolean) {
  const child = fork(new URL("./multi-host-session.ts", import.meta.url), [manifest, name, tui ? "tui" : "rpc"], {
    cwd, env, silent: true, execArgv: ["--experimental-import-meta-resolve"], timeout: 60_000, killSignal: "SIGKILL",
  });
  let output = "";
  const capture = (chunk: Buffer) => { output = (output + chunk).slice(-8192); };
  child.stdout!.on("data", capture);
  child.stderr!.on("data", capture);
  const closed = new Promise<void>(resolve => child.once("close", () => resolve()));
  const events = on(child, "message", { close: ["close"] });
  const failure = () => `host ${name} exited (${child.signalCode ?? child.exitCode})\n${output}`;
  const post = (input: string) => {
    assert.ok(child.connected, failure());
    child.send(input);
  };
  const send: Host = async (input, at = "done") => {
    if (at !== "ready") post(input);
    const next = await events.next();
    assert.ok(!next.done, `${failure()}\nwaiting for ${at} after ${input}`);
    const reply: Reply = next.value[0];
    assert.equal(reply.at, at, `host ${name} after ${input}: ${JSON.stringify(reply)}`);
    return reply;
  };
  return {
    send, pid: child.pid,
    async close() {
      post("close");
      await closed;
      assert.equal(child.exitCode, 0, failure());
    },
    async cleanup() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await closed;
    },
  };
}

function checkStatus(reply: Reply, override?: Mode) {
  assert.match(reply.text, /Workspace history: enabled/);
  assert.match(reply.text, new RegExp(`Mode: ${override ?? "direct"} `));
  assert.ok(reply.text.includes(`Workspace default: direct; session: ${override ?? "Workspace default"}`), reply.text);
}

// Park in the last UI callback before save. Releasing both callbacks does not
// serialize the actual changes behind command dispatch or menu construction.
async function prepareMode(host: Host, mode: Mode) {
  const menu = await host("/workspace-history settings", "select");
  assert.ok(menu.choices?.includes("Session mode"), menu.text);
  const options = await host("Session mode", "select");
  const choice = options.choices?.find(label => label.startsWith(`${mode} `));
  assert.ok(choice, options.text);
  if (mode === "direct") {
    const prompt = await host(choice, "confirm");
    assert.match(prompt.text, /Session mode .*direct/);
    return () => host("yes");
  }
  return () => host(choice);
}

function checkMode(reply: Reply, mode: Mode) {
  assert.ok(reply.text.includes(`Updated: Session mode = ${mode} `), reply.text);
  assert.ok(reply.text.includes(`Effective mode: ${mode} `), reply.text);
}

async function runCase(manifest: string, scenario: Scenario) {
  const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "wsfp-multi-host-"));
  const hosts: ReturnType<typeof spawnHost>[] = [];
  const ids = new Set<string>();
  try {
    const root = await fs.realpath(sandbox);
    const home = path.join(root, "home"), tmp = path.join(root, "tmp"), cwd = path.join(root, "repo");
    await Promise.all([home, tmp, cwd].map(dir => fs.mkdir(dir, { mode: 0o700 })));
    const env = {
      PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp,
      PI_CODING_AGENT_DIR: path.join(home, ".pi", "agent"), PI_OFFLINE: "1", JITI_FS_CACHE: "0",
      GIT_CEILING_DIRECTORIES: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull,
      GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C",
    };
    const settings = JSON.stringify({
      workspaceHistoryForPi: { mode: "direct", language: "en" },
      compaction: { enabled: false }, retry: { enabled: false },
    });
    const settingsFile = path.join(cwd, ".pi/settings.json");
    const configFile = path.join(cwd, ".pi/agent/state/workspace-history-for-pi/config.json");
    await fs.mkdir(path.join(cwd, ".pi"));
    await fs.writeFile(settingsFile, settings);
    for (const name of ["A", "B"]) await fs.writeFile(path.join(cwd, `${name}.txt`), `${name}0\n`);
    const git = (...args: string[]) => promisify(execFile)("git", args, { cwd, env, timeout: 15_000 });
    await git("init", "-q");
    await git("add", "--", "A.txt", "B.txt", ".pi/settings.json");
    await git("-c", "user.name=Pi test", "-c", "user.email=pi@example.invalid", "commit", "-qm", "v0");
    const unchanged = async () => {
      assert.equal(await fs.readFile(settingsFile, "utf8"), settings);
      await assert.rejects(fs.stat(configFile), { code: "ENOENT" }, "session mode wrote a workspace flag");
    };
    const files = async (a: number, b: number, message: string) => {
      const values = await Promise.all(["A.txt", "B.txt"].map(file => fs.readFile(path.join(cwd, file), "utf8")));
      assert.deepEqual(values, [`A${a}\n`, `B${b}\n`], message);
    };
    const open = async (name: string, tui = false) => {
      const host = spawnHost(manifest, cwd, env, name, tui);
      hosts.push(host);
      const { text: id } = await host.send("", "ready");
      assert.ok(id && !ids.has(id), `duplicate or missing session id: ${id}`);
      ids.add(id);
      assert.equal(new Set(hosts.map(h => h.pid)).size, ids.size);
      return host.send;
    };
    const status = "/workspace-history status";
    const a = await open("A", scenario === "open undo menu"), b = await open("B");
    checkStatus(await a(status));
    checkStatus(await b(status));
    if (scenario === "concurrent session modes") {
      for (const [left, right] of [["readonly", "readonly"], ["direct", "direct"], ["readonly", "review"]] as const) {
        const [releaseA, releaseB] = await Promise.all([prepareMode(a, left), prepareMode(b, right)]);
        const [ra, rb] = await Promise.all([releaseA(), releaseB()]);
        checkMode(ra, left);
        checkMode(rb, right);
        checkStatus(await a(status), left);
        checkStatus(await b(status), right);
        await unchanged();
      }
    } else if (scenario === "open undo menu") {
      await a("write");
      const dialog = await a("/undo", "select");
      assert.match(dialog.text, /Undo turn 1:/);
      assert.ok(dialog.choices?.includes("Files only"));
      const release = await prepareMode(b, "review");
      const changed = await release();
      const c = await open("C");
      const started = await c(status);
      try { await b("write"); }
      catch (cause) {
        throw new Error(`B write failed with A in /undo. B settings: ${changed.text}\nC startup: ${started.text}`, { cause });
      }
      await files(1, 1, "B must write while A is still in /undo");
      checkStatus(started);
      checkMode(changed, "review");
      checkStatus(await b(status), "review");
      await a(""); // Escape only after B and C finish.
      await files(1, 1, "cancelling the menu must not restore either file");
    } else {
      const write = scenario === "read then write";
      const paused = await a(write ? "read-write" : "read", "after-read");
      assert.equal(paused.text, "A.txt");
      await b("write");
      await files(0, 1, "B must finish before A receives its next model reply");
      // Comparing bytes alone would miss a redo that rewrites B with the same content.
      const bFile = path.join(cwd, "B.txt");
      const before = await fs.stat(bFile, { bigint: true });
      await a("resume");
      await files(write ? 1 : 0, 1, "unexpected files after A settled");
      const undo = await a("/undo --files-only");
      await files(0, 1, `A's undo must leave B intact: ${undo.text}`);
      if (write) {
        const redo = await a("/redo");
        await files(1, 1, `A's redo must only replay A: ${redo.text}`);
      }
      const after = await fs.stat(bFile, { bigint: true });
      assert.deepEqual([after.ino, after.mtimeNs], [before.ino, before.mtimeNs], "A rewrote B's file");
    }
    await Promise.all(hosts.map(host => host.close()));
    await unchanged();
  } finally {
    await Promise.all(hosts.map(host => host.cleanup()));
    await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Supply an installed SDK package.json directly for a manual compatibility run. */
export async function runMultiHostGate(manifest: string, scenario?: Scenario): Promise<void> {
  for (const item of scenario ? [scenario] : multiHostCases) await runCase(path.resolve(manifest), item);
}
