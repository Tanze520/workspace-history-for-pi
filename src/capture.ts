import { GitRunner, indexEntries } from "./git.ts";
import { CaptureBudget } from "./capture-budget.ts";
import { checkVisibility, convertedPaths, fallbackBlobs, regularMode, verifyAbsent } from "./capture-git.ts";
import { checkedPath, isWithin, readLink, readRegular, statOrAbsent } from "./capture-io.ts";
import { checkProject, checkRootFile, checkScope } from "./workspace.ts";
import type { Store } from "./store.ts";
import { ROOT_FILES_REL, projectTurnHasGitChanges, type Content, type FileChange, type HeadInfo, type IndexEntry, type Project, type ProjectTurn, type Scope, type Settings, type TurnRecord, type UntrackedFiles } from "./types.ts";
import { t } from "./i18n.ts";
import { isBinary, nowIso, randomId, sha256 } from "./util.ts";

export interface ContentInfo {
  content: Content;
  type: "file" | "symlink";
  mode?: number;
  binary: boolean;
}

interface ProjectBefore {
  project: Project;
  head: HeadInfo;
  refsBefore: Map<string, string>;
  indexRaw: Buffer;
  indexFp: string;
  stashSha: string | null;
  modes: Map<string, number>;
  ignored: Set<string>;
  d0: Map<string, ContentInfo>;
}

export interface RunObservationInfo {
  prompt: string;
  userEntryId: string;
  beforeLeafId: string;
  startedAt: string;
  canUndoConversation: boolean;
  generation: number;
}

interface Observation {
  info: RunObservationInfo;
  git: GitRunner;
  budget: CaptureBudget;
  before: Promise<ProjectBefore[] | null>;
  untrackedFiles: UntrackedFiles;
  settling: boolean;
}

export interface SettleInput {
  seq: number;
  sessionId: string;
  finalLeafId: string;
  generation: number;
}

const ABSENT: ContentInfo = { content: null, type: "file", binary: false };
const NO_HEAD: HeadInfo = { ref: "HEAD", sha: null };

/** Abort siblings on the first error, but do not resolve the worker group until all I/O has actually returned. */
async function workers<T, R>(items: T[], limit: number, budget: CaptureBudget, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const work = async () => {
    try {
      while (next < items.length) {
        budget.check();
        const i = next++;
        out[i] = await fn(items[i]);
      }
    } catch (error) { budget.controller.abort(error); }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, work));
  budget.check();
  return out;
}

function change(path: string, before: ContentInfo, after: ContentInfo, source: FileChange["beforeSource"]): FileChange {
  return { path, before: before.content, after: after.content, beforeSource: source,
    beforeType: before.type, afterType: after.content ? after.type : before.type,
    modeBefore: before.mode, modeAfter: after.mode, binary: before.binary || after.binary };
}

function same(a: ContentInfo, b: ContentInfo): boolean {
  return a.content?.sha256 === b.content?.sha256 && a.type === b.type && a.mode === b.mode;
}

export class Capture {
  private run: Observation | null = null;
  private lastFailure: string | undefined;
  private readonly outstanding = new Set<Promise<unknown>>();
  private readonly scope: Scope;
  private readonly git: GitRunner;
  private readonly store: Store;
  private readonly settings: Settings;
  private readonly warn: (message: string) => void;

  constructor(scope: Scope, git: GitRunner, store: Store, settings: Settings, warn: (message: string) => void) {
    this.scope = scope; this.git = git; this.store = store; this.settings = settings; this.warn = warn;
  }

  get active(): boolean { return this.run !== null; }
  get failed(): boolean { return this.lastFailure !== undefined; }
  get failureReason(): string | undefined { return this.lastFailure; }
  get currentPrompt(): string { return this.run?.info.prompt ?? ""; }
  get activeGeneration(): number | undefined { return this.run?.info.generation; }

  private track<T>(p: Promise<T>): Promise<T> {
    this.outstanding.add(p);
    const done = () => { this.outstanding.delete(p); };
    void p.then(done, done);
    return p;
  }

  beginBefore(info: RunObservationInfo): boolean {
    if (this.run) return false;
    this.lastFailure = undefined;
    const budget = new CaptureBudget(this.settings);
    const run: Observation = { info: { ...info }, budget, git: this.git.fork(budget.signal, this.settings.maxGitOutputBytes), before: Promise.resolve(null), untrackedFiles: this.settings.untrackedFiles, settling: false };
    this.run = run;
    run.before = budget.phase(() => this.track(this.before(run))).catch((error) => {
      if (this.run === run) this.report(error, true);
      return null;
    });
    return true;
  }

  private report(error: unknown, before: boolean): void {
    this.lastFailure = error instanceof Error ? error.message : String(error);
    this.warn(t(before ? "capture.beforeFailed" : "settle.failed", { msg: this.lastFailure }));
  }

  cancel(): void {
    const run = this.run;
    this.run = null; // even a result already queued as a microtask can no longer publish
    run?.budget.controller.abort(new Error("Observation cancelled"));
  }

  async drain(): Promise<void> { while (this.outstanding.size) await Promise.allSettled([...this.outstanding]); }
  async waitBefore(): Promise<void> { if (this.run) await this.run.before; }

  private async filePath(p: Project, rel: string): Promise<string> {
    const abs = p.rel === ROOT_FILES_REL ? await checkRootFile(this.scope, rel) : await checkedPath(p.root, rel);
    if (rel.toLowerCase().split("/").includes(".repo") || isWithin(this.store.stateDir, abs)) throw new Error(`Refusing capture of workspace metadata: ${rel}`);
    return abs;
  }

  private async snapshot(run: Observation, p: Project, rel: string): Promise<ContentInfo> {
    run.budget.path(p.rel, rel);
    const abs = await this.filePath(p, rel);
    const st = await statOrAbsent(abs);
    if (!st) return ABSENT;
    if (st.nlink > 1 || (!st.isSymbolicLink() && !st.isFile())) throw new Error(`Unsupported directory, special file or hardlink: ${abs}`);
    const reserve = (n: number) => run.budget.reserve(n, abs);
    const link = st.isSymbolicLink();
    const data = link ? await readLink(abs, st, reserve) : await readRegular(abs, st, reserve, run.budget.check);
    await this.filePath(p, rel); // recheck ancestors after the read
    run.budget.check();
    const content = await this.store.putBlob(data);
    return link ? { content, type: "symlink", binary: false } : { content, type: "file", mode: st.mode & 0o7777, binary: isBinary(data) };
  }

  private async dirty(run: Observation, project: Project, ignored?: Set<string>): Promise<Set<string>> {
    const { git, budget, untrackedFiles: uf } = run;
    const { maxPathsPerTurn: cap } = this.settings;
    const remember = ignored && ((path: string) => {
      const rel = path.replace(/\/$/, "");
      if (!ignored.has(rel)) {
        budget.reserve(Buffer.byteLength(rel) + 32, `ignored name: ${rel}`, false);
        ignored.add(rel);
      }
    });
    // Git rejects --ignored=matching with --untracked-files=no. Before a no-policy turn,
    // collect excluded names with normal (never their contents) so a later git add cannot make them look absent.
    let entries = await git.statusPorcelain(project.root, uf === "no" && ignored ? "normal" : uf, cap, remember);
    if (uf === "normal" && entries.some((e) => e.untracked && e.path.endsWith("/"))) {
      // Let Git enumerate descendants with its own ignore/nested-worktree semantics.
      entries = await git.statusPorcelain(project.root, "all", cap, remember);
    }
    const paths = new Set<string>();
    for (const e of entries) {
      if (e.unmerged) throw new Error(`Unmerged Git index: ${e.path}`);
      if (uf === "no" && e.untracked) {
        remember?.(e.path);
        continue;
      }
      for (const rel of e.origPath ? [e.path, e.origPath] : [e.path]) {
        if (rel.endsWith("/")) throw new Error(`Incomplete Git status: unexpanded directory or embedded repository ${rel}`);
        budget.path(project.rel, rel);
        paths.add(rel);
      }
    }
    return paths;
  }

  /** Clean canonical blobs need no content read. Git omits exact Unix modes and may clean/encode bytes;
   * inspect metadata and batch attributes so exceptional worktree representations get an actual before snapshot. */
  private async inspectIndex(run: Observation, p: Project, raw: Buffer, paths: Set<string>, modes: Map<string, number>, before: boolean): Promise<void> {
    const autoCrlf = await checkVisibility(run.git, p.root);
    let batch: IndexEntry[] = [];
    const inspect = async () => {
      if (!batch.length) return;
      const attrs = before && !autoCrlf ? await convertedPaths(run.git, p.root, batch) : new Set<string>();
      await workers(batch, 4, run.budget, async (e) => {
        const abs = await this.filePath(p, e.path), st = await statOrAbsent(abs);
        const mode = regularMode(e.mode);
        const actual = st && (st.mode & 0o7777);
        if (!st || st.nlink !== 1 || (mode !== undefined ? !st.isFile() : !st.isSymbolicLink()) || (before && (autoCrlf || attrs.has(e.path))) ||
          (!before && mode !== undefined && actual !== (modes.get(e.path) ?? mode))) {
          run.budget.path(p.rel, e.path);
          paths.add(e.path);
        } else if (before && mode !== undefined && actual !== null && actual !== mode) {
          // Permissions are metadata, not evidence that clean file *bytes* require a snapshot.
          modes.set(e.path, actual);
        }
      });
      batch = [];
    };
    for (const e of indexEntries(raw)) {
      run.budget.check();
      if (e.stage !== 0) throw new Error(`Unmerged index: ${e.path}`);
      if (e.mode === "160000") {
        if (paths.has(e.path)) throw new Error(`Unsupported changed submodule: ${e.path}`);
        continue;
      }
      if (regularMode(e.mode) === undefined && e.mode !== "120000") throw new Error(`Unsupported index mode ${e.mode}: ${e.path}`);
      if (!paths.has(e.path)) batch.push(e);
      if (batch.length === 1024) await inspect();
    }
    await inspect();
  }

  private async before(run: Observation): Promise<ProjectBefore[]> {
    const { git, budget } = run;
    await checkScope(this.scope);
    if (this.scope.skipped.length || !this.scope.projects.length) throw new Error(`Incomplete project scope: ${this.scope.reason ?? (this.scope.skipped.join(", ") || "no projects")}`);
    const inputs = [...this.scope.projects];
    if (this.scope.rootFiles?.length) inputs.push({ root: this.scope.workspaceRoot, rel: ROOT_FILES_REL, key: "_root_files" });
    const projects = await workers(inputs, this.settings.maxConcurrency, budget, async (project) => {
      const b: ProjectBefore = { project, head: NO_HEAD, refsBefore: new Map(), indexRaw: Buffer.alloc(0), indexFp: "", stashSha: null, modes: new Map(), ignored: new Set(), d0: new Map() };
      let paths: Set<string>;
      if (project.rel === ROOT_FILES_REL) {
        if (this.scope.kind !== "repo" || project.root !== this.scope.workspaceRoot || !this.scope.rootFiles?.length) throw new Error("Invalid rootFiles scope");
        paths = new Set(this.scope.rootFiles);
      } else {
        await checkProject(this.scope, project, git);
        paths = await this.dirty(run, project, b.ignored);
        b.head = await git.headInfo(project.root);
        b.refsBefore = await git.localHeads(project.root);
        for (const [ref, oid] of b.refsBefore) budget.reserve(Buffer.byteLength(ref) + oid.length, `retained Git ref: ${project.rel}`, false);
        b.indexRaw = await git.indexRaw(project.root);
        budget.reserve(b.indexRaw.length, `retained Git index: ${project.rel}`, false);
        b.indexFp = sha256(b.indexRaw);
        b.stashSha = await git.stashSha(project.root);
        await this.inspectIndex(run, project, b.indexRaw, paths, b.modes, true);
      }
      for (const rel of paths) b.d0.set(rel, await this.snapshot(run, project, rel));
      if (project.rel !== ROOT_FILES_REL) await checkProject(this.scope, project, git);
      return b;
    });
    await checkScope(this.scope);
    return projects;
  }

  private async afterProject(run: Observation, b: ProjectBefore): Promise<ProjectTurn> {
    const { git, budget } = run, p = b.project, root = p.root;
    const pt: ProjectTurn = { project: p.rel, headBefore: b.head, headAfter: b.head, headMoved: false, commitsCreated: 0, createdCommitShas: [],
      commitsPushed: false, resetTarget: null, mergesInRange: 0, stagingChanged: false, indexBefore: null, indexBeforeFp: b.indexFp, indexAfterFp: b.indexFp,
      inProgressAfter: [], stashChanged: false, d0Paths: [], preTurnDirtyFiles: [], files: [],
      untrackedFiles: p.rel === ROOT_FILES_REL ? undefined : run.untrackedFiles, unavailablePaths: [] };
    if (p.rel === ROOT_FILES_REL) {
      if (b.d0.size !== this.scope.rootFiles?.length || !this.scope.rootFiles.every((name) => b.d0.has(name))) throw new Error("rootFiles scope changed");
      for (const [rel, pre] of b.d0) {
        const post = await this.snapshot(run, p, rel);
        if (!same(pre, post)) pt.files.push(change(rel, pre, post, "snapshot"));
      }
      return pt;
    }
    await checkProject(this.scope, p, git);
    const paths = await this.dirty(run, p);
    for (const rel of b.d0.keys()) paths.add(rel);
    pt.d0Paths = [...b.d0.keys()];
    pt.headAfter = await git.headInfo(root);
    pt.headMoved = b.head.ref !== pt.headAfter.ref || b.head.sha !== pt.headAfter.sha;
    const tip = pt.headAfter.sha;
    if (pt.headMoved) {
      const diff = b.head.sha && tip ? await git.diffNameOnly(root, b.head.sha, tip, this.settings.maxPathsPerTurn)
        : (b.head.sha ?? tip) ? await git.lsTreeNames(root, (b.head.sha ?? tip)!, this.settings.maxPathsPerTurn) : [];
      for (const rel of diff) { budget.path(p.rel, rel); paths.add(rel); }
    }
    const indexAfter = await git.indexRaw(root);
    pt.indexAfterFp = sha256(indexAfter);
    pt.stagingChanged = pt.indexAfterFp !== b.indexFp;
    await this.inspectIndex(run, p, indexAfter, paths, b.modes, false);

    // At turn start every staged, unmerged or raw-only path was observed explicitly (or rejected).
    // For every other tracked path the *old* stage-0 entry is also its old HEAD tree blob,
    // even if HEAD moved. No per-file ls-tree/pathspecs and no accidental fallback to today's index.
    const fallback = new Map<string, IndexEntry>();
    for (const e of indexEntries(b.indexRaw)) {
      if (!paths.has(e.path) || b.d0.has(e.path)) continue;
      if (regularMode(e.mode) === undefined && e.mode !== "120000") throw new Error(`Unsupported old index mode ${e.mode}: ${e.path}`);
      fallback.set(e.path, e);
    }
    const added = [...paths].filter((rel) => !b.d0.has(rel) && !fallback.has(rel));
    verifyAbsent(b.ignored, added, budget.check);
    const blobs = await fallbackBlobs(git, root, [...fallback.values()], budget, this.store, this.settings.maxGitOutputBytes);
    for (const rel of paths) {
      const post = await this.snapshot(run, p, rel), d0 = b.d0.get(rel), e = fallback.get(rel);
      const pre: ContentInfo = d0 ?? (e ? { ...blobs.get(e.sha)!, type: e.mode === "120000" ? "symlink" : "file", mode: b.modes.get(e.path) ?? regularMode(e.mode) } : ABSENT);
      const f = change(rel, pre, post, d0 ? "snapshot" : e ? (pt.headMoved ? "headBefore" : "index") : "absent");
      if (!same(pre, post)) pt.files.push(f);
      else if (d0) pt.preTurnDirtyFiles!.push(f);
    }

    if (pt.headMoved && tip) {
      const exclude = new Set(b.refsBefore.values());
      if (b.head.sha) exclude.add(b.head.sha);
      const created = await git.revListExcluding(root, tip, [...exclude]) as string[];
      pt.createdCommitShas = created;
      pt.commitsCreated = created.length;
      if (created.length) {
        const target = pt.headAfter.ref !== "HEAD" ? b.refsBefore.get(`refs/heads/${pt.headAfter.ref}`) ?? b.head.sha : b.head.sha;
        if (target && await git.isAncestor(root, target, tip)) pt.resetTarget = target;
        pt.mergesInRange = await git.revListExcluding(root, tip, [...exclude], { merges: true, count: true }) as number;
        for (const id of created) if ((await git.remoteBranchesContaining(root, id)).length) { pt.commitsPushed = true; break; }
      }
    }
    pt.inProgressAfter = await git.inProgress(root);
    pt.stashChanged = (await git.stashSha(root)) !== b.stashSha;
    if (pt.stagingChanged) { budget.check(); pt.indexBefore = await this.store.putCompressed(b.indexRaw); }
    await checkProject(this.scope, p, git);
    return pt;
  }

  async settle(input: SettleInput): Promise<TurnRecord | null> {
    const run = this.run;
    if (!run || run.settling || run.info.generation !== input.generation) return null;
    run.settling = true;
    try {
      const before = await run.before;
      if (!before || this.run !== run) return null;
      const projects = await run.budget.phase(() => this.track((async () => {
        await checkScope(this.scope);
        const results = await workers(before, this.settings.maxConcurrency, run.budget, (b) => this.afterProject(run, b));
        await checkScope(this.scope);
        return results.filter((p) => p.files.length || projectTurnHasGitChanges(p));
      })()));
      if (this.run !== run || run.budget.signal.aborted || !projects.length) return null;
      const { info } = run;
      return { id: `t-${input.seq}-${randomId()}`, seq: input.seq, sessionId: input.sessionId, prompt: info.prompt,
        userEntryId: info.userEntryId, beforeLeafId: info.beforeLeafId, finalLeafId: input.finalLeafId,
        startedAt: info.startedAt, settledAt: nowIso(), projects, canUndoConversation: info.canUndoConversation };
    } catch (error) {
      if (this.run === run) this.report(error, false);
      return null;
    } finally { if (this.run === run) this.run = null; }
  }
}
