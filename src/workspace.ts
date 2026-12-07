import { promises as fs } from "node:fs";
import path from "node:path";
import { GitRunner } from "./git.ts";
import type { Project, Scope } from "./types.ts";
import { t } from "./i18n.ts";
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
    const seen = new Set<string>();
    for (const rel of lines) {
      // project.list 只能含仓库内相对路径；非法项与归一化后的重复项直接过滤。
      if (rel.includes("\x00") || path.isAbsolute(rel) || path.win32.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) continue;
      const dir = path.resolve(repoRoot, rel);
      const normalizedRel = toPosix(path.relative(repoRoot, dir)) || ".";
      if (seen.has(dir)) continue;
      seen.add(dir);
      if (!(await exists(dir))) {
        skipped.push(rel);
        continue;
      }
      const root = await realpathSafe(dir);
      if (!(await git.isInsideWorkTree(root))) {
        skipped.push(rel);
        continue;
      }
      projects.push({ root, rel: normalizedRel, key: projectKey(normalizedRel) });
    }
    if (projects.length === 0) {
      return { kind: "none", workspaceRoot: repoRoot, projects: [], reason: t("scope.noProjects"), skipped };
    }
    let inside: Project | undefined;
    for (const project of projects) {
      if ((cwdReal === project.root || cwdReal.startsWith(project.root + path.sep)) && (!inside || project.root.length > inside.root.length)) {
        inside = project;
      }
    }
    if (inside) return { kind: "repo", workspaceRoot: repoRoot, projects: [inside], skipped };
    return { kind: "repo", workspaceRoot: repoRoot, projects, skipped };
  }

  const top = await git.topLevel(cwdReal);
  if (!top) {
    return { kind: "none", workspaceRoot: cwdReal, projects: [], reason: t("scope.notGit"), skipped: [] };
  }
  const root = await realpathSafe(top);
  return { kind: "git", workspaceRoot: root, projects: [{ root, rel: ".", key: projectKey(".") }], skipped: [] };
}

export function describeScope(scope: Scope): string {
  if (scope.kind === "none") return t("scope.unavailable", { reason: scope.reason ?? t("scope.unknownReason") });
  const kind = scope.kind === "repo" ? t("scope.repoKind") : t("scope.gitKind");
  const list = scope.projects.map((p) => (p.rel === "." ? "." : p.rel)).join(", ");
  return t("scope.describe", { kind, root: scope.workspaceRoot, n: scope.projects.length, list });
}
