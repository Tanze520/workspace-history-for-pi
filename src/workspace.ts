import { promises as fs } from "node:fs";
import path from "node:path";
import { GitRunner } from "./git.ts";
import type { Project, Scope } from "./types.ts";
import { exists, realpathSafe, sha256, toPosix } from "./util.ts";

/** 向上查找含 `.repo/project.list` 的目录 */
export async function findRepoRoot(start: string): Promise<string | null> {
  let current = path.resolve(start);
  for (;;) {
    if (await exists(path.join(current, ".repo", "project.list"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function projectKey(rel: string): string {
  if (rel === "." || rel === "") return "_root";
  const safe = rel.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "p";
  return `${safe}-${sha256(rel).slice(0, 8)}`;
}

async function readProjectList(repoRoot: string): Promise<string[]> {
  try {
    const text = await fs.readFile(path.join(repoRoot, ".repo", "project.list"), "utf8");
    return text
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !s.startsWith("#"));
  } catch {
    return [];
  }
}

/**
 * 作用域解析：
 * - 有 .repo/project.list：cwd 在某项目内 → 只管该项目；否则管全部项目
 * - 无 .repo：git toplevel 单项目
 * - 都没有：不可用
 */
export async function resolveScope(cwd: string, git: GitRunner): Promise<Scope> {
  const cwdReal = await realpathSafe(cwd);
  const repoRoot = await findRepoRoot(cwdReal);
  if (repoRoot) {
    const lines = await readProjectList(repoRoot);
    const projects: Project[] = [];
    const skipped: string[] = [];
    for (const rel of lines) {
      const dir = path.join(repoRoot, rel);
      if (!(await exists(dir))) {
        skipped.push(rel);
        continue;
      }
      const root = await realpathSafe(dir);
      if (!(await git.isInsideWorkTree(root))) {
        skipped.push(rel);
        continue;
      }
      projects.push({ root, rel: toPosix(rel), key: projectKey(toPosix(rel)) });
    }
    if (projects.length === 0) {
      return { kind: "none", workspaceRoot: repoRoot, projects: [], reason: ".repo/project.list 中没有可用的 git 项目", skipped };
    }
    const inside = projects.find((p) => cwdReal === p.root || cwdReal.startsWith(p.root + path.sep));
    if (inside) return { kind: "repo", workspaceRoot: repoRoot, projects: [inside], skipped };
    return { kind: "repo", workspaceRoot: repoRoot, projects, skipped };
  }

  const top = await git.topLevel(cwdReal);
  if (!top) {
    return { kind: "none", workspaceRoot: cwdReal, projects: [], reason: "当前目录不是 git 仓库（也没有 .repo/project.list）", skipped: [] };
  }
  const root = await realpathSafe(top);
  return { kind: "git", workspaceRoot: root, projects: [{ root, rel: ".", key: projectKey(".") }], skipped: [] };
}

export function describeScope(scope: Scope): string {
  if (scope.kind === "none") return `不可用：${scope.reason ?? "未知原因"}`;
  const where = scope.kind === "repo" ? "repo 工作区" : "git 仓库";
  const list = scope.projects.map((p) => (p.rel === "." ? "." : p.rel)).join(", ");
  return `${where} ${scope.workspaceRoot}；作用域 ${scope.projects.length} 个项目：${list}`;
}
