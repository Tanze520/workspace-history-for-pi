import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { findPackageJSON } from "node:module";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const hostName = "@earendil-works/pi-coding-agent";

async function findHostManifest(): Promise<string | undefined> {
  if (process.env.PI_TEST_HOST_ROOT) return path.resolve(process.env.PI_TEST_HOST_ROOT, "package.json");
  try {
    const peer = findPackageJSON(hostName, import.meta.url);
    if (peer) return peer;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw error;
  }
  // npm's pi executable is a symlink into the package. Never execute a PATH shim to discover it.
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const cli = await fs.realpath(path.join(dir, "pi")).catch(() => undefined);
    if (!cli) continue;
    const manifest = findPackageJSON(pathToFileURL(cli).href, import.meta.url);
    if (manifest && path.basename(manifest) === "package.json" && JSON.parse(await fs.readFile(manifest, "utf8")).name === hostName) return manifest;
  }
  return undefined;
}

test("Pi 1.8 SDK: repeated writes, undo/redo, no-tools, root and cancelled tree navigation", async (t) => {
  const manifest = await findHostManifest();
  if (!manifest) return t.skip(`No ${hostName} SDK found; set PI_TEST_HOST_ROOT to the installed Pi 1.8 package directory`);
  const pkg = JSON.parse(await fs.readFile(manifest, "utf8"));
  assert.equal(pkg.name, hostName, manifest);
  assert.match(pkg.version, /^1\.8\./, `Expected a Pi 1.8 host at ${manifest}, got ${pkg.version}`);
  t.diagnostic(`${pkg.name}@${pkg.version}: ${manifest}`);

  const sandbox = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "wsfp-host-")));
  t.after(() => fs.rm(sandbox, { recursive: true, force: true }));
  const home = path.join(sandbox, "home"), tmp = path.join(sandbox, "tmp");
  await Promise.all([fs.mkdir(home, { mode: 0o700 }), fs.mkdir(tmp, { mode: 0o700 })]);
  const worker = new URL("./helpers/host-session.ts", import.meta.url).href;
  // A fresh process is essential: Pi caches paths/providers at import time. Do not pass
  // the parent's keys, proxy, NODE_OPTIONS, Git overrides, Pi session, or user settings.
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--experimental-import-meta-resolve", "--input-type=module", "-e",
    "const {runGate} = await import(process.argv[1]); await runGate(process.argv[2]);", worker, manifest,
  ], {
    cwd: sandbox, timeout: 90_000, maxBuffer: 1024 * 1024,
    env: {
      PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp,
      PI_CODING_AGENT_DIR: path.join(home, ".pi", "agent"), PI_OFFLINE: "1", JITI_FS_CACHE: "0",
      GIT_CEILING_DIRECTORIES: sandbox, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull,
      GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C",
    },
  });
  // Do not accept a skipped/early-exiting child (even a clean exit) as an acceptance run.
  assert.match(stdout, /^HOST_GATE_OK$/m);
});

test("Pi 1.8 SDK: observer, restore apply digests and namespaced redo", async (t) => {
  const manifest = await findHostManifest();
  if (!manifest) return t.skip(`No ${hostName} SDK found; set PI_TEST_HOST_ROOT to the installed Pi 1.8 package directory`);
  const sandbox = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "wsfp-safe-host-")));
  t.after(() => fs.rm(sandbox, { recursive: true, force: true }));
  const home = path.join(sandbox, "home"), tmp = path.join(sandbox, "tmp");
  await Promise.all([fs.mkdir(home, { mode: 0o700 }), fs.mkdir(tmp, { mode: 0o700 })]);
  const worker = new URL("./helpers/host-safe-session.ts", import.meta.url).href;
  const { stdout } = await promisify(execFile)(process.execPath, [
    "--experimental-import-meta-resolve", "--input-type=module", "-e",
    "const {runSafeGate} = await import(process.argv[1]); await runSafeGate(process.argv[2]);", worker, manifest,
  ], {
    cwd: sandbox, timeout: 90_000, maxBuffer: 1024 * 1024,
    env: {
      PATH: process.env.PATH, HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp,
      PI_CODING_AGENT_DIR: path.join(home, ".pi", "agent"), PI_OFFLINE: "1", JITI_FS_CACHE: "0",
      GIT_CEILING_DIRECTORIES: sandbox, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: os.devNull,
      GIT_ATTR_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C",
    },
  });
  assert.match(stdout, /^SAFE_HOST_GATE_OK$/m);
});
