/** POSIX reference release gate: a missing real host, a skipped test, or an empty suite is a failure. */
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const temp = await fs.mkdtemp(path.join(os.tmpdir(), "wsfp-release-"));
try {
  const home = path.join(temp, "home"), tmp = path.join(temp, "tmp");
  await Promise.all([fs.mkdir(home, { mode: 0o700 }), fs.mkdir(tmp, { mode: 0o700 })]);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp,
    PI_CODING_AGENT_DIR: path.join(home, ".pi", "agent"), PI_OFFLINE: "1", JITI_FS_CACHE: "0",
    GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull,
    GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "file", LC_ALL: "zh_CN.UTF-8", NO_COLOR: "1",
  };
  if (process.env.PI_TEST_HOST_ROOT) env.PI_TEST_HOST_ROOT = path.resolve(process.env.PI_TEST_HOST_ROOT);
  const p = spawn(process.execPath, ["--test", "--test-concurrency=3", "--test-timeout=90000", "--test-reporter=tap", "tests/*.test.ts"], { cwd: root, env, stdio: ["ignore", "pipe", "inherit"] });
  const closed = new Promise<number>((resolve, reject) => { p.once("error", reject); p.once("close", (code) => resolve(code ?? 1)); });
  const gates = [
    /Pi 1\.8 SDK multi-host: concurrent session modes/, /multi-host: read then write/, /multi-host: read only/, /multi-host: open undo menu/,
    /Pi 1\.8 SDK: repeated writes/, /readonly, review apply digests/, /render with installed pi-tui:/, /processes: live\/dangling/, /injected ENOSPC after real file rename/,
  ];
  let tests = 0, skipped = -1;
  for await (const line of readline.createInterface({ input: p.stdout })) {
    console.log(line);
    if (/^ok \d+ - /.test(line) && !/# (?:SKIP|TODO)/i.test(line)) {
      const index = gates.findIndex(pattern => pattern.test(line));
      if (index !== -1) gates.splice(index, 1);
    }
    const n = /^# tests (\d+)$/.exec(line), s = /^# skipped (\d+)$/.exec(line);
    if (n) tests = Number(n[1]);
    if (s) skipped = Number(s[1]);
  }
  const code = await closed;
  if (code || !tests || skipped !== 0 || gates.length) {
    console.error(`Release gate failed: exit=${code}, tests=${tests}, skipped=${skipped}, missing=${gates.map(x=>x.source).join(", ")}`);
    process.exitCode = 1;
  }
} finally { await fs.rm(temp, { recursive: true, force: true }); }
