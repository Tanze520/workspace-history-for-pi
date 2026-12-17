import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { findPackageJSON } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { multiHostCases, runMultiHostGate } from "./helpers/multi-host.ts";

const hostName = "@earendil-works/pi-coding-agent";

async function findHostManifest(): Promise<string | undefined> {
  if (process.env.PI_TEST_HOST_ROOT) return path.resolve(process.env.PI_TEST_HOST_ROOT, "package.json");
  try {
    const peer = findPackageJSON(hostName, import.meta.url);
    if (peer) return peer;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ERR_MODULE_NOT_FOUND") throw error;
  }
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const cli = await fs.realpath(path.join(dir, "pi")).catch(() => undefined);
    if (!cli) continue;
    const manifest = findPackageJSON(pathToFileURL(cli).href, import.meta.url);
    if (manifest && JSON.parse(await fs.readFile(manifest, "utf8")).name === hostName) return manifest;
  }
}

for (const scenario of multiHostCases) {
  test(`Pi 1.8 SDK multi-host: ${scenario}`, async t => {
    const manifest = await findHostManifest();
    if (!manifest) return t.skip(`No ${hostName} SDK found; set PI_TEST_HOST_ROOT to the installed Pi 1.8 package directory`);
    const pkg = JSON.parse(await fs.readFile(manifest, "utf8"));
    assert.equal(pkg.name, hostName, manifest);
    assert.match(pkg.version, /^1\.8\./, `Expected a Pi 1.8 host at ${manifest}, got ${pkg.version}`);
    t.diagnostic(`${pkg.name}@${pkg.version}: ${manifest}`);
    await runMultiHostGate(manifest, scenario);
  });
}
