import { promises as fs } from "node:fs";
import path from "node:path";
import { checkedPath, exactText, isWithin, readRegular, statOrAbsent } from "./capture-io.ts";
import { GitRunner } from "./git.ts";
import { ROOT_FILES_REL, type Project, type Scope } from "./types.ts";
import { t } from "./i18n.ts";
import { sha256, toPosix } from "./util.ts";

/** A missing/broken project.list is not permission to fall back to an enclosing Git repo. */
export async function findRepoRoot(start: string): Promise<string | null> {
  let current = path.resolve(start);
  for (;;) {
    if (await statOrAbsent(path.join(current, ".repo"))) return current;
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function projectKey(rel: string): string {
  if (rel === ROOT_FILES_REL) return "_root_files";
  if (rel === ".") return "_root";
  const safe = rel.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "p";
  return `${safe}-${sha256(rel).slice(0, 8)}`;
}

const manifests = new WeakMap<Scope, string>();
async function projectList(root: string): Promise<Buffer> {
  const abs = await checkedPath(root, ".repo/project.list");
  return readRegular(abs, await fs.lstat(abs), (n) => {
    if (n > 4 * 1024 * 1024) throw new Error(`project.list exceeds 4 MiB: ${abs}`);
  }, () => {});
}

/** Recheck the resolved scope before and after each observation; never use a disappeared project as an empty one. */
export async function checkScope(scope: Scope): Promise<void> {
  if (scope.kind === "none" || await fs.realpath(scope.workspaceRoot) !== scope.workspaceRoot) throw new Error(`Workspace unavailable: ${scope.workspaceRoot}`);
  const expected = manifests.get(scope);
  if (expected && sha256(await projectList(scope.workspaceRoot)) !== expected) throw new Error(".repo/project.list changed; reload the workspace scope");
}

export async function checkProject(scope: Scope, project: Project, git: GitRunner): Promise<void> {
  const dir = path.resolve(scope.workspaceRoot, project.rel);
  if (project.rel === ROOT_FILES_REL || !isWithin(scope.workspaceRoot, dir) || dir !== project.root || await fs.realpath(dir) !== dir) {
    throw new Error(`Unsafe project path: ${project.rel}`);
  }
  const top = await git.topLevel(dir);
  if (!top || !path.isAbsolute(top) || path.resolve(top) !== dir || await fs.realpath(top) !== dir) throw new Error(`Git topLevel mismatch: ${dir} (got ${top ?? "none"})`);
}

function metadata(rel: string): boolean {
  const segs = rel.toLowerCase().split("/");
  return segs.some((s) => s === ".git" || s === ".repo") || /(?:^|\/)(?:\.agents|\.pi|agent)\/state(?:\/|$)/i.test(rel);
}

/** Validated again on observation: an allowed ancestor may have become a symlink or embedded repository. */
export async function checkRootFile(scope: Scope, name: string): Promise<string> {
  if (typeof name !== "string" || !name || Buffer.from(name).toString("utf8") !== name || name.startsWith("!") || /[\x00-\x1f\\*?\[\]{}]/.test(name) || /[!+@]\(/.test(name) || /^[A-Za-z]:/.test(name) || metadata(name)) {
    throw new Error(`Unsafe rootFiles path: ${JSON.stringify(name)}`);
  }
  const abs = await checkedPath(scope.workspaceRoot, name);
  for (const p of scope.projects) {
    if (p.rel !== ROOT_FILES_REL && (isWithin(p.root, abs) || isWithin(abs, p.root))) throw new Error(`rootFiles overlaps manifest project ${p.rel}: ${name}`);
  }
  // A missing/skipped listed worktree must not turn into extra-file coverage either.
  for (const rel of scope.skipped) {
    const dir = path.resolve(scope.workspaceRoot, rel);
    if (isWithin(scope.workspaceRoot, dir) && (isWithin(dir, abs) || isWithin(abs, dir))) throw new Error(`rootFiles overlaps skipped project: ${name}`);
  }
  for (let parent = path.dirname(abs); parent !== scope.workspaceRoot; parent = path.dirname(parent)) {
    if (await statOrAbsent(path.join(parent, ".git"))) throw new Error(`rootFiles inside nested Git worktree: ${name}`);
  }
  const st = await statOrAbsent(abs);
  if (st && !st.isFile() && !st.isSymbolicLink()) throw new Error(`rootFiles requires an exact file (not directory/special): ${name}`);
  return abs;
}

/** names must come from trusted project settings. Invalid configuration fails atomically with a reason. */
export async function configureRootFiles(scope: Scope, cwd: string, names: string[]): Promise<void> {
  delete scope.rootFiles; // scope.projects contains Git worktrees only, never the repo root allowlist
  if (!names.length || scope.kind !== "repo" || await fs.realpath(cwd) !== scope.workspaceRoot) return;
  await checkScope(scope);
  const unique = [...new Set(names)];
  const exact = new Set(unique);
  for (const name of unique) {
    await checkRootFile(scope, name);
    for (let i = name.indexOf("/"); i !== -1; i = name.indexOf("/", i + 1)) {
      if (exact.has(name.slice(0, i))) throw new Error(`Overlapping rootFiles targets: ${name}`);
    }
  }
  scope.rootFiles = unique;
}

export async function resolveScope(cwd: string, git: GitRunner): Promise<Scope> {
  const cwdReal = await fs.realpath(cwd);
  const repoRoot = await findRepoRoot(cwdReal);
  if (repoRoot) {
    const scope: Scope = { kind: "repo", workspaceRoot: repoRoot, projects: [], skipped: [] };
    let lines: string[];
    try {
      const bytes = await projectList(repoRoot);
      manifests.set(scope, sha256(bytes));
      lines = exactText(bytes).split("\n").map((s) => s.trim()).filter((s) => s && !s.startsWith("#"));
    } catch (error) {
      return { ...scope, kind: "none", reason: `.repo/project.list: ${(error as Error).message}` };
    }
    const seen = new Set<string>();
    const problems: string[] = [];
    for (const rel of lines) {
      if (rel.includes("\x00") || rel.includes("\\") || path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.split("/").includes("..") || metadata(rel)) {
        scope.skipped.push(rel);
        problems.push(`Unsafe manifest entry: ${JSON.stringify(rel)}`);
        continue;
      }
      const root = path.resolve(repoRoot, rel);
      if (seen.has(root)) continue;
      seen.add(root);
      const normalized = toPosix(path.relative(repoRoot, root)) || ".";
      const project = { root, rel: normalized, key: projectKey(normalized) };
      try { await checkProject(scope, project, git); }
      catch (e) { scope.skipped.push(rel); problems.push(`${rel}: ${(e as Error).message}`); continue; }
      scope.projects.push(project);
    }
    const inside = scope.projects.filter((p) => isWithin(p.root, cwdReal)).sort((a, b) => b.root.length - a.root.length)[0];
    if (inside && cwdReal !== repoRoot) scope.projects = [inside];
    if (problems.length) scope.reason = problems.slice(0, 8).join("; ");
    if (!scope.projects.length) { scope.kind = "none"; scope.reason = `${t("scope.noProjects")}${scope.reason ? `: ${scope.reason}` : ""}`; }
    return scope;
  }

  const top = await git.topLevel(cwdReal);
  if (!top) return { kind: "none", workspaceRoot: cwdReal, projects: [], reason: t("scope.notGit"), skipped: [] };
  if (!path.isAbsolute(top)) throw new Error(`Non-absolute Git topLevel: ${top}`);
  const root = await fs.realpath(top);
  if (!isWithin(root, cwdReal)) throw new Error(`Git topLevel does not contain cwd: ${top}`);
  return { kind: "git", workspaceRoot: root, projects: [{ root, rel: ".", key: projectKey(".") }], skipped: [] };
}

export function describeScope(scope: Scope): string {
  if (scope.kind === "none") return t("scope.unavailable", { reason: scope.reason ?? t("scope.unknownReason") });
  const kind = scope.kind === "repo" ? t("scope.repoKind") : t("scope.gitKind");
  const list = [...scope.projects.map((p) => p.rel), ...(scope.rootFiles?.length ? [`rootFiles(${scope.rootFiles.length})`] : [])].join(", ");
  return t("scope.describe", { kind, root: scope.workspaceRoot, n: scope.projects.length, list });
}
