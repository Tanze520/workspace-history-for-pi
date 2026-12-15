import type { Stats } from "node:fs";
import path from "node:path";
import { GitRunner, indexEntries } from "./git.ts";
import { CaptureBudget } from "./capture-budget.ts";
import { checkIndependent, checkVisibility, convertedPaths, fallbackBlobs, regularMode, trackedPaths, trackedTarget, untrackedTargets, verifyAbsent } from "./capture-git.ts";
import { checkedPath, isWithin, metadataFingerprint, readLink, readRegular, statOrAbsent } from "./capture-io.ts";
import { expectedEditHash } from "./edit-proof.ts";
import { checkProject, checkRootFile, checkScope, manifestProjects } from "./workspace.ts";
import type { Store } from "./store.ts";
import { ROOT_FILES_REL, projectTurnHasGitChanges, type Content, type FileChange, type HeadInfo, type IndexEntry, type Project, type ProjectTurn, type Scope, type Settings, type TurnRecord, type UntrackedFiles } from "./types.ts";
import { t } from "./i18n.ts";
import { ToolTrace, type ToolCall } from "./provenance.ts";
import { isBinary, nowIso, randomId, sha256, toPosix } from "./util.ts";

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
  excluded: Map<string, string>;
  targets: Map<string, ContentInfo>;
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
  tools: Promise<void>;
  trace: ToolTrace;
  gap: boolean;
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

/** The parent may ignore an exact untracked worktree marker, never a tracked path
 * on either side of that boundary. Lookups scale with path depth, not project count. */
class Boundaries {
  readonly roots = new Set<string>();
  private readonly ancestors = new Set<string>();

  add(rel: string): void {
    this.roots.add(rel);
    for (let i = rel.indexOf("/"); i !== -1; i = rel.indexOf("/", i + 1)) this.ancestors.add(rel.slice(0, i));
  }

  check(rel: string): void {
    for (let end = rel.length; end > 0; end = rel.lastIndexOf("/", end - 1)) {
      if (this.roots.has(rel.slice(0, end)) || (end === rel.length && this.ancestors.has(rel))) {
        throw new Error(`Tracked path or submodule overlaps nested project: ${rel}`);
      }
    }
  }
}

export class Capture {
  private run: Observation | null = null;
  private lastFailure: string | undefined;
  private lastGap = false;
  private readonly byRoot: Map<string, Project>;
  private readonly boundaries = new Map<Project, Boundaries>();
  private readonly frontier = new Map<Project, string[]>();
  private readonly outstanding = new Set<Promise<unknown>>();
  private readonly scope: Scope;
  private readonly git: GitRunner;
  private readonly store: Store;
  private readonly settings: Settings;
  private readonly warn: (message: string) => void;

  constructor(scope: Scope, git: GitRunner, store: Store, settings: Settings, warn: (message: string) => void) {
    this.scope = scope; this.git = git; this.store = store; this.settings = settings; this.warn = warn;
    this.byRoot = new Map(manifestProjects(scope).map((p) => [p.root, p]));
    if (scope.kind !== "repo") return;
    const selected = new Set(scope.projects), excludedParents = new Map<Project, Project>();
    for (const child of this.byRoot.values()) {
      if (child.root === scope.workspaceRoot) continue;
      const parent = this.owner(path.dirname(child.root));
      if (!parent) continue;
      if (!selected.has(parent)) { excludedParents.set(child, parent); continue; }
      const bounds = this.boundaries.get(parent) ?? new Boundaries();
      bounds.add(toPosix(path.relative(parent.root, child.root)));
      this.boundaries.set(parent, bounds);
      if (!selected.has(child)) this.frontier.set(child, []);
    }
    // Check every ancestor of an active subtree, batching siblings in their common parent.
    const pending = [...selected];
    while (pending.length) {
      const child = pending.pop()!, parent = excludedParents.get(child);
      if (!parent) continue;
      const names = this.frontier.get(parent) ?? [];
      if (!names.length) pending.push(parent);
      names.push(toPosix(path.relative(parent.root, child.root)));
      this.frontier.set(parent, names);
    }
  }

  private owner(absolute: string): Project | undefined {
    for (let dir = absolute; ; dir = path.dirname(dir)) {
      const project = this.byRoot.get(dir);
      if (project || dir === this.scope.workspaceRoot || dir === path.dirname(dir)) return project;
    }
  }

  private async checkFrontier(run: Observation): Promise<void> {
    // Active projects already check their own worktree and full index on both sides.
    await workers([...this.frontier], this.settings.maxConcurrency, run.budget, async ([project, children]) => {
      await checkProject(this.scope, project, run.git);
      if (children.length) await checkIndependent(run.git, project.root, children);
    });
  }

  get coverageGap(): boolean { return this.lastGap; }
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
    this.lastGap = false;
    const budget = new CaptureBudget(this.settings);
    const run: Observation = { info: { ...info }, budget, git: this.git.fork(budget.signal, this.settings.maxGitOutputBytes),
      before: Promise.resolve(null), tools: Promise.resolve(), trace: new ToolTrace(), gap: false, untrackedFiles: this.settings.untrackedFiles, settling: false };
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

  /** Tool reads share the capture budget and are serialized with settlement. Calls themselves may overlap. */
  observeToolPath(absolute: string, call?: ToolCall): Promise<void> {
    return this.toolEvent(absolute, call, "start");
  }

  observeToolResult(absolute: string, call: ToolCall, failed: boolean): Promise<void> {
    return this.toolEvent(absolute, call, failed ? "error" : "finish");
  }

  private toolEvent(absolute: string, call: ToolCall | undefined, phase: "start" | "finish" | "error"): Promise<void> {
    const run = this.run;
    if (!run || run.settling || (!call && run.untrackedFiles !== "agent")) return Promise.resolve();
    run.tools = run.tools.then(async () => {
      const before = await run.before;
      if (!before || this.run !== run || run.budget.signal.aborted) return;
      if (phase === "error" || (phase === "finish" && call && !run.trace.accepts(absolute, call))) {
        run.trace.invalidate(absolute);
        return;
      }
      try {
        const sample = await run.budget.phase(() => this.track(this.observeTarget(run, before, absolute, phase === "start", phase === "start" ? call : undefined)));
        if (!call) return;
        if (!sample) run.trace.invalidate(absolute);
        else if (phase === "start") run.trace.start(absolute, call, sample);
        else run.trace.finish(absolute, call, sample);
      } catch (error) { if (this.run === run) this.report(error, phase === "start"); }
    });
    return run.tools;
  }

  private async toolStat(p: Project, rel: string) {
    const abs = await this.filePath(p, rel);
    for (let dir = path.dirname(abs); dir !== p.root; dir = path.dirname(dir)) {
      if (await statOrAbsent(path.join(dir, ".git"))) throw new Error(`Tool path inside embedded repository: ${rel}`);
    }
    const st = await statOrAbsent(abs);
    if (st?.isDirectory()) throw new Error(`Tool target is a directory: ${rel}`);
    return st;
  }

  private async observeTarget(run: Observation, before: ProjectBefore[], absolute: string, start: boolean, call?: ToolCall): Promise<ContentInfo | undefined> {
    if (!path.isAbsolute(absolute) || path.resolve(absolute) !== absolute) throw new Error(`Unsafe absolute tool path: ${absolute}`);
    const owner = this.owner(absolute);
    const b = before.find((item) => item.project === owner) ?? before.find((item) =>
      item.project.rel === ROOT_FILES_REL && item.d0.has(toPosix(path.relative(item.project.root, absolute))));
    if (!b) return; // outside the selected projects / rootFiles
    const p = b.project, rel = toPosix(path.relative(p.root, absolute));
    await checkScope(this.scope);
    if (p.rel === ROOT_FILES_REL) return this.snapshot(run, p, rel, { persist: false, call });
    await checkProject(this.scope, p, run.git);
    const st = await this.toolStat(p, rel);
    const tracked = st && await trackedTarget(run.git, p.root, rel);
    if (st && !tracked && (run.untrackedFiles === "no" || !(await untrackedTargets(run.git, p.root, [rel])).has(rel))) return;
    const retain = start && !tracked && run.untrackedFiles === "agent" && !b.d0.has(rel) && !b.targets.has(rel);
    // A missing path needs no second lookup: do not read a new, possibly excluded file in that window.
    run.budget.path(p.rel, rel);
    const changedEarlier = retain && (st ? await metadataFingerprint(absolute) : undefined) !== b.excluded.get(rel);
    const sample = st ? await this.snapshot(run, p, rel, { initial: st, persist: retain, call }) : ABSENT;
    if (retain) b.targets.set(rel, sample);
    if (changedEarlier) {
      run.gap = true;
      return; // The tool preimage is not evidence of the original state.
    }
    return sample;
  }

  private async filePath(p: Project, rel: string): Promise<string> {
    this.boundaries.get(p)?.check(rel);
    const abs = p.rel === ROOT_FILES_REL ? await checkRootFile(this.scope, rel) : await checkedPath(p.root, rel);
    if (rel.toLowerCase().split("/").includes(".repo") || isWithin(this.store.stateDir, abs)) throw new Error(`Refusing capture of workspace metadata: ${rel}`);
    return abs;
  }

  /** A staged deletion can also name an ignored replacement. Authorize the actual payload
   * from the live index or an allowed Git-visible untracked path, never from status alone. */
  private async *snapshots(run: Observation, b: ProjectBefore, paths: Set<string>): AsyncGenerator<[string, ContentInfo]> {
    const p = b.project, names = [...paths];
    for (let i = 0; i < names.length; i += 128) {
      const batch = names.slice(i, i + 128);
      const stats = await workers(batch, 4, run.budget, async rel => statOrAbsent(await this.filePath(p, rel)));
      const present = batch.filter((_, index) => stats[index]);
      const allowed = p.rel === ROOT_FILES_REL ? new Set(present) : await trackedPaths(run.git, p.root, present);
      if (p.rel !== ROOT_FILES_REL && run.untrackedFiles !== "no") {
        const others = present.filter(rel => !allowed.has(rel) && (run.untrackedFiles !== "agent" || b.targets.has(rel)));
        for (const rel of await untrackedTargets(run.git, p.root, others)) allowed.add(rel);
      }
      for (const [index, rel] of batch.entries()) {
        run.budget.check();
        const initial = stats[index];
        if (initial && !allowed.has(rel)) throw new Error(`Refusing excluded worktree payload: ${rel}`);
        yield [rel, initial ? await this.snapshot(run, p, rel, { initial }) : ABSENT];
      }
    }
  }

  private async snapshot(run: Observation, p: Project, rel: string,
    options: { initial?: Stats; persist?: boolean; call?: ToolCall }): Promise<ContentInfo> {
    run.budget.path(p.rel, rel);
    const abs = await this.filePath(p, rel);
    // readRegular and readLink verify the same inode and timestamps after authorization.
    const st = options.initial ?? await statOrAbsent(abs);
    if (!st) return ABSENT;
    if (st.nlink > 1 || (!st.isSymbolicLink() && !st.isFile())) throw new Error(`Unsupported directory, special file or hardlink: ${abs}`);
    const reserve = (n: number) => run.budget.reserve(n, abs);
    const link = st.isSymbolicLink();
    const data = link ? await readLink(abs, st, reserve) : await readRegular(abs, st, reserve, run.budget.check);
    await this.filePath(p, rel); // recheck ancestors after the read
    run.budget.check();
    // Retain only a fingerprint for intermediate tool samples; store blobs for restorable snapshots.
    if (options.call?.tool === "edit" && !link) {
      options.call.expectedHash = expectedEditHash(data, options.call.edits, this.settings.maxFileBytes);
      run.budget.check();
    }
    const content = options.persist === false ? { sha256: sha256(data), size: data.length } : await this.store.putBlob(data);
    return link ? { content, type: "symlink", binary: false } : { content, type: "file", mode: st.mode & 0o7777, binary: isBinary(data) };
  }

  private async dirty(run: Observation, b: ProjectBefore, before: boolean): Promise<Set<string>> {
    const { git, budget, untrackedFiles: uf } = run;
    const { project, ignored } = b;
    const nested = this.boundaries.get(project);
    const cap = this.settings.maxPathsPerTurn + (nested?.roots.size ?? 0);
    const marker = (name: string) => name.endsWith("/") && nested?.roots.has(name.slice(0, -1));
    const remember = before ? ((path: string) => {
      if (marker(path)) return;
      const rel = path.replace(/\/$/, "");
      if (!ignored.has(rel)) {
        budget.reserve(Buffer.byteLength(rel) + 32, `ignored name: ${rel}`, false);
        ignored.add(rel);
      }
    }) : undefined;
    // Compare exact untracked names even under the no-content policy. A collapsed directory
    // can hide creations, deletions and renames. Keep the original exclusions for verifyAbsent:
    // a later git add does not establish that a path was absent when the turn began.
    const policy = uf === "no" || uf === "agent" ? "all" : uf;
    let entries = await git.statusPorcelain(project.root, policy, cap, remember);
    if (uf === "normal" && entries.some((e) => e.untracked && e.path.endsWith("/") && !marker(e.path))) {
      // Let Git enumerate descendants with its own ignore/nested-worktree semantics.
      entries = await git.statusPorcelain(project.root, "all", cap, remember);
    }
    const paths = new Set<string>(), excluded: string[] = [];
    for (const e of entries) {
      if (e.unmerged) throw new Error(`Unmerged Git index: ${e.path}`);
      if (e.untracked && marker(e.path)) continue;
      if ((uf === "no" || uf === "agent") && e.untracked) {
        if (e.path.endsWith("/")) throw new Error(`Incomplete Git status: embedded repository ${e.path}`);
        budget.path(project.rel, e.path);
        if (before) remember!(e.path); // Keep exclusions separate for verifyAbsent.
        excluded.push(e.path);
        continue;
      }
      for (const rel of e.origPath ? [e.path, e.origPath] : [e.path]) {
        if (rel.endsWith("/")) throw new Error(`Incomplete Git status: unexpanded directory or embedded repository ${rel}`);
        nested?.check(rel);
        budget.path(project.rel, rel);
        paths.add(rel);
      }
    }
    // No file bytes are read for these paths. A changed stamp is a gap, not a restore target.
    await workers(excluded, 4, budget, async rel => {
      const stamp = await metadataFingerprint(await this.filePath(project, rel));
      if (before) {
        budget.reserve(Buffer.byteLength(stamp) + 32, "untracked metadata", false);
        b.excluded.set(rel, stamp);
      } else {
        if (!b.targets.has(rel) && b.excluded.get(rel) !== stamp) run.gap = true;
        b.excluded.delete(rel);
      }
    });
    if (!before) for (const rel of b.excluded.keys()) {
      if (!b.targets.has(rel)) { run.gap = true; break; }
    }
    return paths;
  }

  /** Clean canonical blobs need no content read. Git omits exact Unix modes and may clean/encode bytes;
   * inspect metadata and batch attributes so exceptional worktree representations get an actual before snapshot. */
  private async inspectIndex(run: Observation, p: Project, raw: Buffer, paths: Set<string>, modes: Map<string, number>, before: boolean): Promise<void> {
    const autoCrlf = await checkVisibility(run.git, p.root, before && raw.length > 0);
    const nested = this.boundaries.get(p);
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
      nested?.check(e.path);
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
    await this.checkFrontier(run);
    const inputs = [...this.scope.projects];
    if (this.scope.rootFiles?.length) inputs.push({ root: this.scope.workspaceRoot, rel: ROOT_FILES_REL, key: "_root_files" });
    const projects = await workers(inputs, this.settings.maxConcurrency, budget, async (project) => {
      const b: ProjectBefore = { project, head: NO_HEAD, refsBefore: new Map(), indexRaw: Buffer.alloc(0), indexFp: "", stashSha: null, modes: new Map(), ignored: new Set(), excluded: new Map(), targets: new Map(), d0: new Map() };
      let paths: Set<string>;
      if (project.rel === ROOT_FILES_REL) {
        if (this.scope.kind !== "repo" || project.root !== this.scope.workspaceRoot || !this.scope.rootFiles?.length) throw new Error("Invalid rootFiles scope");
        paths = new Set(this.scope.rootFiles);
      } else {
        await checkProject(this.scope, project, git);
        paths = await this.dirty(run, b, true);
        b.head = await git.headInfo(project.root);
        b.refsBefore = await git.localHeads(project.root);
        for (const [ref, oid] of b.refsBefore) budget.reserve(Buffer.byteLength(ref) + oid.length, `retained Git ref: ${project.rel}`, false);
        b.indexRaw = await git.indexRaw(project.root);
        budget.reserve(b.indexRaw.length, `retained Git index: ${project.rel}`, false);
        b.indexFp = sha256(b.indexRaw);
        b.stashSha = await git.stashSha(project.root);
        await this.inspectIndex(run, project, b.indexRaw, paths, b.modes, true);
      }
      for await (const [rel, pre] of this.snapshots(run, b, paths)) b.d0.set(rel, pre);
      if (project.rel !== ROOT_FILES_REL) await checkProject(this.scope, project, git);
      return b;
    });
    await checkScope(this.scope);
    return projects;
  }

  /**
   * Include a new tool target only if Git sees a non-ignored file or a tracked change.
   * Prefer the original index entry over a later tool sample for formerly tracked files.
   */
  private async includeTargets(run: Observation, b: ProjectBefore, paths: Set<string>, fallback: Map<string, IndexEntry>): Promise<void> {
    const present: string[] = [];
    for (const [rel, pre] of b.targets) {
      if (fallback.has(rel)) continue;
      if (!paths.has(rel) && await this.toolStat(b.project, rel)) { present.push(rel); continue; }
      if (pre.content) { b.d0.set(rel, pre); paths.add(rel); } // deleted, staged or committed
    }
    const visible = await untrackedTargets(run.git, b.project.root, present);
    for (const rel of present) {
      const pre = b.targets.get(rel)!;
      if (!visible.has(rel)) {
        if (pre.content) throw new Error(`Previously untracked tool target is no longer visible: ${rel}`);
        continue;
      }
      if (pre.content) b.d0.set(rel, pre);
      paths.add(rel);
    }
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
        const post = await this.snapshot(run, p, rel, {});
        if (!same(pre, post)) pt.files.push(change(rel, pre, post, "snapshot"));
      }
      return pt;
    }
    await checkProject(this.scope, p, git);
    const paths = await this.dirty(run, b, false);
    for (const rel of b.d0.keys()) paths.add(rel);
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

    // Staged and converted files already have before-images; unmerged entries abort capture.
    // For other tracked paths, recover the original bytes from the saved stage-0 entries,
    // not the live index or the new HEAD.
    const fallback = new Map<string, IndexEntry>();
    for (const e of indexEntries(b.indexRaw)) {
      if (!paths.has(e.path) || b.d0.has(e.path)) continue;
      if (regularMode(e.mode) === undefined && e.mode !== "120000") throw new Error(`Unsupported old index mode ${e.mode}: ${e.path}`);
      fallback.set(e.path, e);
    }
    if (b.targets.size) await this.includeTargets(run, b, paths, fallback);
    pt.d0Paths = [...b.d0.keys()];
    const added = [...paths].filter((rel) => !b.d0.has(rel) && !fallback.has(rel));
    verifyAbsent(b.ignored, added, budget.check);
    const blobs = await fallbackBlobs(git, root, [...fallback.values()], budget, this.store, this.settings.maxGitOutputBytes);
    for await (const [rel, post] of this.snapshots(run, b, paths)) {
      const d0 = b.d0.get(rel), e = fallback.get(rel);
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
      await run.tools;
      if (!before || this.run !== run || run.budget.signal.aborted) return null;
      const projects = await run.budget.phase(() => this.track((async () => {
        await checkScope(this.scope);
        await this.checkFrontier(run);
        const results = await workers(before, this.settings.maxConcurrency, run.budget, (b) => this.afterProject(run, b));
        await checkScope(this.scope);
        return results.filter((p) => p.files.length || projectTurnHasGitChanges(p));
      })()));
      if (this.run !== run || run.budget.signal.aborted) return null;
      this.lastGap = run.gap;
      if (!projects.length) return null;
      for (const project of projects) for (const file of project.files) {
        run.trace.classify(path.resolve(this.scope.workspaceRoot, project.project, file.path), file);
      }
      const { info } = run;
      return { id: `t-${input.seq}-${randomId()}`, seq: input.seq, sessionId: input.sessionId, prompt: info.prompt,
        coverage: run.gap ? "partial" : "complete",
        userEntryId: info.userEntryId, beforeLeafId: info.beforeLeafId, finalLeafId: input.finalLeafId,
        startedAt: info.startedAt, settledAt: nowIso(), projects, canUndoConversation: info.canUndoConversation };
    } catch (error) {
      if (this.run === run) this.report(error, false);
      return null;
    } finally { if (this.run === run) this.run = null; }
  }
}
