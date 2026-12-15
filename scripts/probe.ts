/**
 * Estimate the state location and time read-only Git queries without opening a history store.
 * Usage: node scripts/probe.ts <directory> [directory ...]
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { DEFAULT_SETTINGS } from "../src/config.ts";
import { GitRunner } from "../src/git.ts";
import { parseIndexEntries } from "../src/git.ts";
import { resolveScope, describeScope } from "../src/workspace.ts";
import { formatBytes } from "../src/util.ts";

async function probe(cwd: string): Promise<void> {
  const git = new GitRunner(DEFAULT_SETTINGS.gitTimeoutMs, DEFAULT_SETTINGS.maxConcurrency);
  console.log(`\n=== ${cwd}`);
  const t0 = Date.now();
  const scope = await resolveScope(cwd, git);
  console.log(`作用域：${describeScope(scope)}`);
  if (scope.skipped.length) console.log(`已跳过：${scope.skipped.join(", ")}`);
  const hasAgents = await fs.stat(path.join(scope.workspaceRoot, ".agents")).then((s) => s.isDirectory(), () => false);
  const stateDir = hasAgents ? path.join(scope.workspaceRoot, ".agents", "state", "workspace-history-for-pi") : path.join(scope.workspaceRoot, ".pi", "agent", "state", "workspace-history-for-pi");
  console.log(`存储目录（预计）：${stateDir}`);
  console.log(`解析耗时：${Date.now() - t0}ms`);
  if (scope.kind === "none") return;

  // Time one status pass across the scope, not a full before/after capture.
  const t1 = Date.now();
  const statuses = await Promise.all(scope.projects.map((p) => git.statusPorcelain(p.root)));
  console.log(`${scope.projects.length} 个项目并行 status：${Date.now() - t1}ms；脏路径数：${statuses.reduce((n, s) => n + s.length, 0)}`);
  // Sample up to five projects sequentially. The index timing also includes the HEAD lookup.
  for (const p of scope.projects.slice(0, 5)) {
    const t = Date.now();
    const st = await git.statusPorcelain(p.root);
    const tIdx = Date.now();
    const raw = await git.indexRaw(p.root);
    const head = await git.headInfo(p.root);
    console.log(
      `  ${p.rel}: status ${tIdx - t}ms（${st.length} 条）, ls-files -s ${Date.now() - tIdx}ms（${parseIndexEntries(raw).length} 条, ${formatBytes(raw.length)}）, HEAD ${head.ref}@${head.sha?.slice(0, 10) ?? "unborn"}`,
    );
  }
}

const dirs = process.argv.slice(2);
if (dirs.length === 0) {
  console.log("用法：node scripts/probe.ts <目录> [目录...]");
  process.exit(1);
}
for (const d of dirs) await probe(path.resolve(d));
