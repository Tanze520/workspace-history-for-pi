import { createHash, randomUUID } from "node:crypto";
import { constants, promises as fs, type BigIntStats } from "node:fs";
import path from "node:path";
import { FileActivityConflict, type Store } from "./store.ts";
import { validatePendingLink } from "./store-records.ts";
import { changeOrigin, ROOT_FILES_REL, type Conflict, type Content, type FileChange, type FileOp, type PlanStep, type Project, type RestoreJournal, type RestoreSummary, type Scope, type TurnRecord } from "./types.ts";
import { getLang, t } from "./i18n.ts";
import { safeJoin, sha256 } from "./util.ts";
import { GitRunner } from "./git.ts";
import { checkProject, checkRootFile, checkScope, manifestProjects } from "./workspace.ts";

const scopeGit = new GitRunner(); // Recheck worktree roots rather than trusting saved paths.

export function branchIds(entries: Array<{ id: string }>): Set<string> {
  return new Set(entries.map((e) => e.id));
}

export function appliedTurns(turns: TurnRecord[], ids: Set<string>): TurnRecord[] {
  return turns.filter((t) => ids.has(t.userEntryId) && (t.anchorVersion !== 2 || ids.has(t.finalLeafId))).sort((a, b) => a.seq - b.seq);
}

export function projectByRel(scope: Scope, rel: string): Project | undefined {
  if (scope.kind === "none") return undefined;
  if (rel === ROOT_FILES_REL) {
    return scope.kind === "repo" && scope.rootFiles?.length ? { root: scope.workspaceRoot, rel, key: "_root_files" } : undefined;
  }
  return scope.projects.find((p) => p.rel === rel);
}

export class RestoreConflictError extends Error {
  readonly conflicts: Conflict[];
  constructor(conflicts: Conflict[], pending = false) {
    super(describeConflicts(conflicts, 10, pending));
    this.name = "RestoreConflictError";
    this.conflicts = conflicts;
  }
}

type Address = Pick<FileOp, "project" | "path">;
function conflict(op: Address, reason = t("conflict.unsafe")): RestoreConflictError {
  return new RestoreConflictError([{ project: op.project, path: op.path, reason }]);
}

/** Resolve only against today's scope, never against step.project.root or a persisted absolute path. */
function resolveOpAbs(op: Address, scope: Scope): string {
  const p = projectByRel(scope, op.project);
  if (!p || typeof op.path !== "string" || op.path.includes("\\") ||
      op.path.toLowerCase().split("/").includes(".repo") || /(?:^|\/)(?:\.agents|\.pi|agent)\/state(?:\/|$)/i.test(op.path) ||
      (p.rel === ROOT_FILES_REL && !scope.rootFiles?.includes(op.path))) throw conflict(op);
  const abs = safeJoin(p.root, op.path);
  const root = path.resolve(scope.workspaceRoot);
  if (!abs || (p.root !== root && !p.root.startsWith(root + path.sep))) throw conflict(op);
  // An enclosing project/whitelist cannot be used to address a nested Git project.
  const overlapsNested = (dir: string) => dir.length >= p.root.length && (abs === dir || abs.startsWith(dir + path.sep) || dir.startsWith(abs + path.sep));
  if (manifestProjects(scope).some((q) => q.rel !== ROOT_FILES_REL && q.rel !== p.rel && overlapsNested(q.root)) ||
      scope.skipped.some((rel) => overlapsNested(path.resolve(root, rel)))) throw conflict(op);
  return abs;
}

function turnSteps(turn: TurnRecord, kind: PlanStep["kind"], scope: Scope, protectedOnly: boolean): PlanStep[] {
  const steps: PlanStep[] = [];
  for (const pt of turn.projects) {
    const project = projectByRel(scope, pt.project);
    const files = protectedOnly ? pt.preTurnDirtyFiles ?? [] : pt.files;
    if (files.some(file => file.attribution === "shared")) throw new Error(t("ownership.blocked"));
    if (!project) throw conflict({ project: pt.project, path: files[0]?.path ?? "" });
    if (pt.unavailablePaths.length) throw new Error(`${t("restore.blobCorrupt")}: ${pt.unavailablePaths[0]}`);
    for (const f of files) resolveOpAbs({ project: pt.project, path: f.path }, scope);
    if (files.length) steps.push({ turnId: turn.id, seq: turn.seq, kind, project, files, coverage: turn.coverage });
  }
  return steps;
}

export function stepsForTurn(turn: TurnRecord, kind: PlanStep["kind"], scope: Scope): PlanStep[] {
  return turnSteps(turn, kind, scope, false);
}

export function preTurnDirtySteps(turn: TurnRecord, scope: Scope): PlanStep[] {
  return turnSteps(turn, "undo", scope, true);
}

export function buildPlan(turns: TurnRecord[], fromIds: Set<string>, toIds: Set<string>, scope: Scope): PlanStep[] {
  const from = appliedTurns(turns, fromIds);
  const to = appliedTurns(turns, toIds);
  const toSet = new Set(to.map((t) => t.id));
  const fromSet = new Set(from.map((t) => t.id));
  const undo = from.filter((t) => !toSet.has(t.id)).reverse().flatMap((t) => stepsForTurn(t, "undo", scope));
  const redo = to.filter((t) => !fromSet.has(t.id)).flatMap((t) => stepsForTurn(t, "redo", scope));
  return [...undo, ...redo];
}

export function planHasFiles(steps: PlanStep[]): boolean {
  return steps.some((s) => s.files.length > 0);
}

type State = NonNullable<FileOp["expected"]> | null;
type Op = FileOp & { expected: State };
type PendingLink = NonNullable<RestoreJournal["pendingLink"]>;
const digest = /^[0-9a-f]{64}$/;
const fileType = (v: unknown) => v === "file" || v === "symlink";
const validMode = (v: number | undefined) => v === undefined || (Number.isInteger(v) && v >= 0 && v <= 0o7777);
function validContent(c: Content): boolean {
  return c === null || (!!c && typeof c.sha256 === "string" && digest.test(c.sha256) && Number.isSafeInteger(c.size) && c.size >= 0);
}
function stateOf(c: Content, type: FileOp["type"], mode?: number): State {
  if (!validContent(c) || !fileType(type) || !validMode(mode)) throw new Error(t("restore.blobCorrupt"));
  return c === null ? null : { sha256: c.sha256, type, mode };
}
function target(op: FileOp): State { return stateOf(op.write, op.type, op.mode); }
function same(a: State, b: State): boolean {
  if (a === null || b === null) return a === b;
  // Legacy snapshots without POSIX permission bits only describe the ordinary 0644 default.
  return a.type === b.type && a.sha256 === b.sha256 &&
    (a.type === "symlink" || process.platform === "win32" || (a.mode ?? 0o644) === (b.mode ?? 0o644));
}
function mismatch(cur: State, expected: State): string {
  return cur && expected && (cur.type !== expected.type || cur.sha256 === expected.sha256)
    ? t("conflict.typeMode") : cur === null ? t("conflict.deleted") : t("conflict.modified");
}

function stepOps(steps: PlanStep[]): Op[] {
  return steps.flatMap((s) => {
    if (s.kind !== "undo" && s.kind !== "redo") throw new Error(t("restore.legacyJournal"));
    const undo = s.kind === "undo";
    return s.files.map((f) => ({
      project: s.project.rel, path: f.path, abs: "", write: undo ? f.before : f.after,
      type: undo ? f.beforeType : f.afterType, mode: undo ? f.modeBefore : f.modeAfter,
      expected: undo ? stateOf(f.after, f.afterType, f.modeAfter) : stateOf(f.before, f.beforeType, f.modeBefore),
      rescue: undo ? f.after : f.before,
      rescueType: undo ? f.afterType : f.beforeType,
      rescueMode: undo ? f.modeAfter : f.modeBefore,
    }));
  });
}

function validateOp(op: FileOp): asserts op is Op {
  if (!op || typeof op.project !== "string" || typeof op.path !== "string" ||
      !validContent(op.write) || !fileType(op.type) || !validMode(op.mode) ||
      (op.expected !== null && (!op.expected || typeof op.expected.sha256 !== "string" || !digest.test(op.expected.sha256) ||
        !fileType(op.expected.type) || !validMode(op.expected.mode)))) throw new Error(t("restore.legacyJournal"));
  if (op.rescue !== undefined) {
    if (!validContent(op.rescue) || !fileType(op.rescueType) || !validMode(op.rescueMode) ||
        !same(stateOf(op.rescue, op.rescueType, op.rescueMode), op.expected ?? null)) throw new Error(t("restore.blobCorrupt"));
  }
}

function missing(e: unknown): boolean { return (e as NodeJS.ErrnoException).code === "ENOENT"; }

/** Check the real root too: a project or one of its ancestors may have been replaced since capture. */
async function safeParents(root: string, abs: string, create = false): Promise<void> {
  if (await fs.realpath(root) !== root || !(await fs.lstat(root)).isDirectory()) throw new Error(t("conflict.unsafe"));
  let dir = root;
  const rel = path.relative(root, path.dirname(abs));
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) throw new Error(t("conflict.unsafe"));
  for (const segment of rel.split(path.sep).filter(Boolean)) {
    dir = path.join(dir, segment);
    let st;
    try { st = await fs.lstat(dir); } catch (e) {
      if (!missing(e)) throw e;
      if (!create) return;
      try { await fs.mkdir(dir); await syncDir(path.dirname(dir)); } catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
      st = await fs.lstat(dir);
    }
    if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(t("conflict.unsafe"));
    try { await fs.lstat(path.join(dir, ".git")); } catch (e) { if (missing(e)) continue; throw e; }
    throw new Error(t("conflict.unsafe")); // never cross a newly embedded worktree
  }
}

function stable(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.nlink === b.nlink && a.size === b.size &&
    a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs && a.mode === b.mode;
}

async function checkedAbs(op: Address, scope: Scope): Promise<string> {
  await checkScope(scope);
  const abs = resolveOpAbs(op, scope);
  if (op.project === ROOT_FILES_REL) await checkRootFile(scope, op.path);
  await safeParents(projectByRel(scope, op.project)!.root, abs);
  return abs;
}

async function statLeaf(abs: string): Promise<BigIntStats | null> {
  try { return await fs.lstat(abs, { bigint: true }); } catch (e) { if (missing(e)) return null; throw e; }
}

function matchesLink(st: BigIntStats, p: PendingLink): boolean {
  return String(st.dev) === p.dev && String(st.ino) === p.ino && Number(st.mode & 0o7777n) === p.mode &&
    (p.type === "file" ? st.isFile() : st.isSymbolicLink());
}

/** Never interpret a directory, special file, permission error, or an unstable read as absence. */
async function current(op: Address, scope: Scope, pin?: PendingLink): Promise<State> {
  const abs = await checkedAbs(op, scope);
  const st = await statLeaf(abs);
  if (!st) return null;
  if (st.nlink !== 1n || (pin && !matchesLink(st, pin))) throw conflict(op, t("conflict.typeMode"));
  return fingerprint(op, abs, st);
}

/** Read only authenticated historical paths and avoid hashing replacements of a different size. */
export async function matchesSnapshot(scope: Scope, project: string, file: FileChange, before: boolean): Promise<boolean> {
  const op = { project, path: file.path };
  const ref = before ? file.before : file.after;
  const expected = stateOf(ref, before ? file.beforeType : file.afterType, before ? file.modeBefore : file.modeAfter);
  const abs = await checkedAbs(op, scope);
  const st = await statLeaf(abs);
  if (!st) return expected === null;
  if (st.nlink !== 1n || (!st.isFile() && !st.isSymbolicLink())) throw conflict(op);
  if (!ref || (st.isFile() && st.size !== BigInt(ref.size))) return false;
  return same(await fingerprint(op, abs, st), expected);
}

async function fingerprint(op: Address, abs: string, st: BigIntStats): Promise<NonNullable<State>> {
  let value: State;
  if (st.isSymbolicLink()) {
    value = { type: "symlink", sha256: sha256(await fs.readlink(abs, { encoding: "buffer" })) };
  } else if (st.isFile()) {
    const handle = await fs.open(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      if (!stable(st, await handle.stat({ bigint: true }))) throw conflict(op, t("conflict.modified"));
      const hash = createHash("sha256");
      const buf = Buffer.allocUnsafe(64 * 1024);
      let size = 0n;
      for (;;) {
        const { bytesRead } = await handle.read(buf, 0, buf.length, null);
        if (!bytesRead) break;
        size += BigInt(bytesRead);
        if (size > st.size) throw conflict(op, t("conflict.modified"));
        hash.update(buf.subarray(0, bytesRead));
      }
      if (size !== st.size) throw conflict(op, t("conflict.modified"));
      value = { type: "file", sha256: hash.digest("hex"), mode: Number(st.mode & 0o7777n) };
    } finally { await handle.close(); }
  } else throw conflict(op, t("conflict.typeMode"));
  if (!stable(st, await fs.lstat(abs, { bigint: true }))) throw conflict(op, t("conflict.modified"));
  return value;
}

/** Only the two specific names in a validated creation may share an inode. Never scan the directory. */
async function observeLink(op: Address, scope: Scope, pin: PendingLink) {
  const abs = await checkedAbs(op, scope);
  const tmp = path.join(path.dirname(abs), pin.tmp);
  const dest = await statLeaf(abs), staged = await statLeaf(tmp);
  const st = dest ?? staged;
  if (st) {
    if (!matchesLink(st, pin) || st.nlink !== (dest && staged ? 2n : 1n) ||
        (dest && staged && !stable(dest, staged)) ||
        !same(await fingerprint(op, dest ? abs : tmp, st), pin)) throw conflict(op, t("conflict.modified"));
    // Recheck parents and both names after the potentially slow hash, just before link/unlink.
    await checkedAbs(op, scope);
    const unchanged = (a: BigIntStats | null, b: BigIntStats | null) => a && b ? stable(a, b) : a === b;
    if (!unchanged(dest, await statLeaf(abs)) || !unchanged(staged, await statLeaf(tmp))) throw conflict(op);
  }
  return { abs, tmp, dest, staged };
}

async function verifiedContent(store: Store, ref: NonNullable<Content>, type: "file" | "symlink", label: string): Promise<Buffer> {
  const data = await store.getBlob(ref);
  if (sha256(data) !== ref.sha256 || data.length !== ref.size || (type === "symlink" && (!data.length || data.includes(0)))) {
    throw new Error(`${t("restore.blobCorrupt")}: ${label}`);
  }
  return data;
}

async function verifiedBlob(store: Store, op: Op): Promise<Buffer> {
  return verifiedContent(store, op.write!, op.type, op.path);
}

async function verifyBlobs(store: Store, ops: Op[]): Promise<void> {
  const checked = new Set<string>();
  for (const op of ops) {
    for (const [ref, type] of [[op.write, op.type], [op.rescue, op.rescueType]] as const) {
      if (!ref || !type) continue;
      const key = `${type}:${ref.sha256}:${ref.size}`;
      if (!checked.has(key)) { await verifiedContent(store, ref, type, op.path); checked.add(key); }
    }
  }
}

/**
 * Validate the entire operation chain, then compare each path with its expected state at the journal offset.
 * Only ops[done] may have been written without a corresponding progress update.
 */
async function inspect(ops: Op[], scope: Scope, done: number, policy: "strict" | "checkout" | "recovery", pin?: PendingLink): Promise<Conflict[]> {
  const paths = new Map<string, { op: Op; last: State; frontier: State; first: number }>();
  const conflicts: Conflict[] = [];
  for (const [i, op] of ops.entries()) {
    validateOp(op);
    const abs = resolveOpAbs(op, scope);
    const p = paths.get(abs);
    if (p && (!same(p.last, op.expected) || p.op.project !== op.project)) throw conflict(op, t("conflict.chain"));
    const next = target(op);
    paths.set(abs, { op: p?.op ?? op, first: p?.first ?? i, last: next, frontier: i < done ? next : p ? p.frontier : op.expected });
  }
  const projects = new Set([...paths.values()].map((p) => p.op.project));
  for (const rel of projects) if (rel !== ROOT_FILES_REL) await checkProject(scope, projectByRel(scope, rel)!, scopeGit);
  const pinnedAbs = pin && resolveOpAbs(ops[pin.index], scope);
  for (const [abs, p] of paths) {
    for (let dir = path.dirname(abs); dir !== path.dirname(dir); dir = path.dirname(dir)) {
      if (paths.has(dir)) throw conflict(p.op, t("conflict.chain"));
    }
    // Keep preflight read-only until the whole chain, other paths and blobs have passed.
    let cur: State;
    if (pin && pinnedAbs === abs) {
      const pair = await observeLink(p.op, scope, pin);
      if (!pair.dest && !pair.staged) throw conflict(p.op);
      cur = pair.dest ? pin : null;
    } else cur = await current(p.op, scope);
    if (same(cur, p.frontier)) continue;
    if (policy === "checkout" && same(cur, target(p.op))) {
      // The confirmed checkout target is the file transaction's starting state, including for compensation.
      ops[p.first] = {
        ...p.op, expected: target(p.op),
        rescue: p.op.write, rescueType: p.op.type, rescueMode: p.op.mode,
      };
      continue;
    }
    if (policy === "recovery" && done < ops.length && resolveOpAbs(ops[done], scope) === abs && same(cur, target(ops[done]))) continue;
    conflicts.push({ project: p.op.project, path: p.op.path, reason: mismatch(cur, p.frontier) });
  }
  return conflicts;
}

/** Check before moving the conversation as well as inside the final write lock. */
export async function assertIdleTargets(store: Store, scope: Scope, steps: PlanStep[], git = false): Promise<void> {
  if (!steps.length && !git) return;
  return assertIdleOps(store, scope, stepOps(steps), git);
}

async function assertIdleOps(store: Store, scope: Scope, ops: Address[], git = false): Promise<void> {
  try { await store.assertFilesIdle(ops.map(op => resolveOpAbs(op, scope)), git); }
  catch (error) {
    if (error instanceof FileActivityConflict) throw new Error(t("activity.conflict", { n: error.count }));
    throw error;
  }
}

export async function checkSteps(steps: PlanStep[], scope: Scope): Promise<Conflict[]> {
  try { return await inspect(stepOps(steps), scope, 0, "strict"); }
  catch (e) { if (e instanceof RestoreConflictError) return e.conflicts; throw e; }
}

export function describeConflicts(conflicts: Conflict[], limit = 10, pending = false): string {
  const lines = conflicts.slice(0, limit).map((c) => `  ${!c.project || c.project === "." ? "" : `${c.project}/`}${c.path}：${c.reason}`);
  if (conflicts.length > limit) lines.push(`  ${t("conflicts.more", { n: conflicts.length - limit })}`);
  return pending ? `${t("recover.pending")}\n${lines.join("\n")}` : t("conflicts.header", { n: conflicts.length, lines: lines.join("\n") });
}

async function preflight(ops: Op[], scope: Scope, store: Store, done: number, policy: Parameters<typeof inspect>[3], pin?: PendingLink): Promise<void> {
  // Checkout inspection can replace a path's first op. Still verify both original blob references.
  const original = policy === "checkout" ? ops.slice() : ops;
  const conflicts = await inspect(ops, scope, done, policy, pin);
  if (conflicts.length) throw new RestoreConflictError(conflicts);
  await verifyBlobs(store, original);
}

/** Check every destination and required blob before starting a compound restore. */
export async function preflightSteps(steps: PlanStep[], scope: Scope, store: Store): Promise<void> {
  if (await store.readJournal()) throw new Error(t("recover.pending"));
  await preflight(stepOps(steps), scope, store, 0, "strict");
}

export interface RestorePreview {
  digest: string;
  lines: string[];
}

function previewState(state: State): string {
  if (state === null) return "absent";
  const hash = state.sha256?.slice(0, 12) ?? "unknown";
  const mode = (state.mode ?? 0o644).toString(8).padStart(4, "0");
  return `${state.type}@${hash} mode=${mode}`;
}

/** Read-only full file plan. The digest identifies a plan, never authorizes a later write. */
export async function previewSteps(steps: PlanStep[], scope: Scope, store: Store): Promise<RestorePreview> {
  await preflightSteps(steps, scope, store);
  const ops = stepOps(steps);
  const operations = ops.map(({ abs: _abs, ...op }) => op);
  const turns = steps.map((step) => ({
    turnId: step.turnId,
    seq: step.seq,
    kind: step.kind,
    project: step.project.rel,
    coverage: step.coverage ?? "legacy",
    origins: step.files.map(changeOrigin),
    attribution: step.files.map(f => f.attribution ?? null),
  }));
  const digest = sha256(JSON.stringify({ version: 2, workspaceRoot: scope.workspaceRoot, turns, operations }));
  const lines: string[] = [];
  const origins = turns.flatMap((step) => step.origins);
  for (const [i, op] of ops.entries()) {
    const action = op.expected === null ? "create" : op.write === null ? "delete" : "replace";
    // Paths are relative to the workspace root: project files carry their project prefix, root loose files none.
    lines.push(`${action} ${op.project === ROOT_FILES_REL || op.project === "." ? "" : `${op.project}/`}${op.path}`);
    lines.push(`  [${t(`origin.${origins[i]}`)}] ${previewState(op.expected)} -> ${previewState(target(op))}`);
  }
  return { digest, lines };
}

async function syncDir(dir: string): Promise<void> {
  if (process.platform === "win32") return; // Windows does not support fsync of a directory fd.
  const handle = await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await handle.sync(); } finally { await handle.close(); }
}

type Change = "restored" | "created" | "deleted" | "noop";
async function finishLink(op: Op, scope: Scope, pin: PendingLink, cancelForward: boolean): Promise<Change> {
  if (op.project !== ROOT_FILES_REL) await checkProject(scope, projectByRel(scope, op.project)!, scopeGit);
  let pair = await observeLink(op, scope, pin);
  const create = !pair.dest && !cancelForward;
  if (create) {
    // The staged directory entry was synced before the proof. Never substitute a new inode.
    if (!pair.staged) throw conflict(op);
    await fs.link(pair.tmp, pair.abs); // atomic no-clobber creation, including symlinks
    pair = await observeLink(op, scope, pin);
    if (!pair.dest || !pair.staged) throw conflict(op);
  }
  if (pair.staged) await fs.unlink(pair.tmp);
  await syncDir(path.dirname(pair.abs));
  if (!same(await current(op, scope, pin), pair.dest ? pin : null)) throw conflict(op, t("conflict.modified"));
  return create ? "created" : "noop";
}

async function applyOne(store: Store, op: Op, scope: Scope, mayHaveLanded: boolean, j: RestoreJournal, index: number): Promise<Change> {
  const abs = resolveOpAbs(op, scope);
  const root = projectByRel(scope, op.project)!.root;
  const dir = path.dirname(abs);
  const next = target(op);
  if (j.pendingLink) {
    const cancelForward = j.phase === "compensating" && j.pendingLink.phase === "apply";
    const result = await finishLink(op, scope, j.pendingLink, cancelForward);
    if (!cancelForward) return result;
    // The forward link is now either absent or a verified single link. Undo it normally.
  }
  const check = async (): Promise<boolean> => {
    if (op.project !== ROOT_FILES_REL) await checkProject(scope, projectByRel(scope, op.project)!, scopeGit);
    const cur = await current(op, scope, j.pendingLink);
    if (mayHaveLanded && same(cur, next)) return false;
    if (!same(cur, op.expected)) throw conflict(op, mismatch(cur, op.expected));
    return !same(cur, next);
  };
  if (!await check()) {
    // A landed rename/unlink may have been interrupted before its directory fsync.
    if (mayHaveLanded) {
      let parent = dir;
      for (;;) {
        try { await syncDir(parent); break; }
        catch (e) { if (!missing(e) || parent === root) throw e; parent = path.dirname(parent); }
      }
    }
    return "noop";
  }
  if (!op.write) {
    await fs.unlink(abs); // check() immediately precedes the destructive operation.
  } else {
    const data = await verifiedBlob(store, op);
    // All slow blob I/O and staging precedes the last expected-state check. Never unlink a symlink to replace it.
    await safeParents(root, abs, true);
    const tmp = path.join(dir, `.wsfp-restore-${randomUUID()}`);
    let staged: BigIntStats | undefined;
    try {
      if (op.type === "symlink") {
        await fs.symlink(data, tmp);
        staged = await fs.lstat(tmp, { bigint: true });
      } else {
        const handle = await fs.open(tmp, "wx", 0o600);
        try {
          staged = await handle.stat({ bigint: true });
          await handle.writeFile(data); await handle.chmod(op.mode ?? 0o644); await handle.sync();
          if (op.expected === null) staged = await handle.stat({ bigint: true });
        } finally { await handle.close(); }
      }
      if (!await check()) return "noop";
      if (op.expected === null) {
        await syncDir(dir);
        j.txId ??= randomUUID(); // Upgrade a txId-less v2 only under the legacy workspace CAS.
        const pin: PendingLink = {
          txId: j.txId, index, phase: j.phase ?? "apply", tmp: path.basename(tmp),
          dev: String(staged.dev), ino: String(staged.ino), mode: Number(staged.mode & 0o7777n),
          type: op.type, sha256: op.write.sha256,
        };
        const armed = { ...j, pendingLink: pin };
        validatePendingLink(armed);
        const owned = staged;
        staged = undefined; // After publication only the journal-aware path may remove this name.
        try { await store.writeJournal(armed); }
        catch (e) {
          // A failed acknowledgement need not mean the proof was not published.
          if ((await store.readJournal())?.pendingLink?.tmp !== pin.tmp) staged = owned;
          throw e;
        }
        return await finishLink(op, scope, pin, false);
      }
      await fs.rename(tmp, abs); // atomic same-directory replacement
      staged = undefined;
    } finally {
      if (staged) {
        await safeParents(root, abs);
        const leaf = await statLeaf(tmp);
        if (leaf?.nlink === 1n && leaf.dev === staged.dev && leaf.ino === staged.ino) await fs.unlink(tmp);
      }
    }
  }
  await syncDir(dir);
  if (!same(await current(op, scope), next)) throw conflict(op, t("conflict.modified"));
  return !op.write ? "deleted" : op.expected === null ? "created" : "restored";
}

function emptySummary(): RestoreSummary { return { restored: 0, created: 0, deleted: 0, modes: 0, conflicts: [], unavailable: [] }; }

async function compensate(store: Store, scope: Scope, j: RestoreJournal, ops: Op[]): Promise<RestoreSummary> {
  const summary = emptySummary();
  validatePendingLink(j);
  if (j.phase !== "compensating") {
    j = { ...j, version: 3, phase: "compensating" };
    await store.writeJournal(j);
  }
  for (let i = j.pendingLink?.index ?? Math.min(j.done, ops.length - 1); i >= 0; i--) {
    const op = ops[i];
    if (op.rescue === undefined || !op.rescueType) throw new Error(t("restore.legacyJournal"));
    const reverse: Op = {
      ...op, write: op.rescue, type: op.rescueType, mode: op.rescueMode,
      expected: target(op), rescue: op.write, rescueType: op.type, rescueMode: op.mode,
    };
    await applyOne(store, reverse, scope, true, j, i);
    j = { ...j, pendingLink: undefined, done: i };
    await store.writeJournal(j);
  }
  // Rolling back a partial write also changes the workspace observed by other captures.
  await store.recordFileActivity(ops.map(op => resolveOpAbs(op, scope)));
  await store.clearJournal(j.txId);
  return summary;
}

type FileCommit = (journal: RestoreJournal) => Promise<void>;

async function execute(store: Store, scope: Scope, j: RestoreJournal, ops: Op[], recovering: boolean, commit?: FileCommit): Promise<RestoreSummary> {
  const summary = emptySummary();
  const start = j.done;
  try {
    for (let i = start; i < ops.length; i++) {
      try {
        const change = await applyOne(store, ops[i], scope, recovering && i === start, j, i);
        if (change !== "noop") summary[change]++;
      } catch (e) { if (e instanceof RestoreConflictError) throw new RestoreConflictError(e.conflicts, true); throw e; }
      j = { ...j, pendingLink: undefined, done: i + 1 };
      await store.writeJournal(j); // also durable for an already-landed/no-op step
    }
    const conflicts = await inspect(ops, scope, ops.length, "strict");
    if (conflicts.length) throw new RestoreConflictError(conflicts, true);
  } catch (error) {
    if (j.version === 3) {
      const latest = await store.readJournal();
      const persistedOps = latest?.ops.map(({ abs: _abs, ...op }) => op);
      const ownOps = j.ops.map(({ abs: _abs, ...op }) => op);
      if (!latest || latest.version !== 3 || latest.txId !== j.txId ||
          !Number.isSafeInteger(latest.done) || latest.done < 0 || latest.done > ops.length ||
          JSON.stringify(persistedOps) !== JSON.stringify(ownOps)) throw error;
      await compensate(store, scope, latest, ops);
      throw new Error(t("restore.compensated"), { cause: error });
    }
    throw error;
  }
  // If session bookkeeping fails, leave the completed journal for /workspace-history recover.
  // Do not compensate after the session may have recorded the new file state.
  await store.recordFileActivity(ops.map(op => resolveOpAbs(op, scope)));
  if (j.fileTurn) await commit?.(j);
  await store.clearJournal(j.txId);
  if (await store.readJournal()) throw new Error(t("recover.pending"));
  return summary;
}

export async function applySteps(steps: PlanStep[], scope: Scope, store: Store, options: {
  allowAlreadyWritten?: boolean;
  compensateOnFailure?: boolean;
  commitFiles?: FileCommit;
  beforeJournal?: () => void;
} = {}): Promise<RestoreSummary> {
  return store.withWorkspaceWrite(async () => {
    if (await store.readJournal()) throw new Error(t("recover.pending"));
    const ops = stepOps(steps);
    await assertIdleOps(store, scope, ops);
    await preflight(ops, scope, store, 0, options.allowAlreadyWritten ? "checkout" : "strict");
    if (!ops.length) return emptySummary();
    const journal: RestoreJournal = options.compensateOnFailure
      ? { version: 3, phase: "apply", txId: randomUUID(), ops, done: 0 }
      : { version: 2, txId: randomUUID(), ops, done: 0 };
    if (options.commitFiles) {
      const { turnId, kind } = steps[0];
      if (steps.some((step) => step.turnId !== turnId || step.kind !== kind)) throw new Error(t("safe.selection"));
      journal.fileTurn = { id: turnId, kind };
    }
    options.beforeJournal?.();
    await store.beginJournal(journal);
    return execute(store, scope, journal, ops, false, options.commitFiles);
  });
}

/** Only the recorded source or exact historical destination (including mode) is admissible after Git. */
export function applyPreTurnDirtySteps(steps: PlanStep[], scope: Scope, store: Store): Promise<RestoreSummary> {
  return applySteps(steps, scope, store, { allowAlreadyWritten: true });
}

export async function recoverJournal(store: Store, scope: Scope, commit?: FileCommit): Promise<RestoreSummary | null> {
  return store.withWorkspaceWrite(async () => {
    const j = await store.readJournal();
    if (!j) return null;
    if ((j.version !== 2 && j.version !== 3) || !Array.isArray(j.ops) || !Number.isSafeInteger(j.done) || j.done < 0 || j.done > j.ops.length ||
        (j.txId !== undefined && (typeof j.txId !== "string" || !j.txId))) throw new Error(t("restore.legacyJournal"));
    const ops = j.ops.map((op) => { validateOp(op); return { ...op, abs: "" }; });
    validatePendingLink(j);
    if (j.version === 3) {
      if (!j.txId || (j.phase !== "apply" && j.phase !== "compensating") || ops.some((op) => op.rescue === undefined)) throw new Error(t("restore.legacyJournal"));
      await verifyBlobs(store, ops);
      if (j.phase === "compensating") {
        await assertIdleOps(store, scope, ops);
        return compensate(store, scope, { ...j, ops }, ops);
      }
    }
    await preflight(ops, scope, store, j.done, "recovery", j.pendingLink);
    await assertIdleOps(store, scope, ops);
    // A v2 journal without txId is safe only while this workspace lease stays held (no release/re-begin gap).
    return execute(store, scope, { ...j, ops }, ops, true, commit);
  });
}

export function describeSummary(s: RestoreSummary): string {
  return [t("summary.restored", { n: s.restored }), t("summary.created", { n: s.created }), t("summary.deleted", { n: s.deleted })].join(getLang() === "en" ? ", " : "，");
}

export function summarizeFileChanges(files: FileChange[]): string {
  const modified = files.filter((f) => f.before && f.after).length;
  const added = files.filter((f) => !f.before && f.after).length;
  const deleted = files.filter((f) => f.before && !f.after).length;
  const out: string[] = [];
  if (modified) out.push(t("changes.modified", { n: modified }));
  if (added) out.push(t("changes.added", { n: added }));
  if (deleted) out.push(t("changes.deleted", { n: deleted }));
  return out.join(getLang() === "en" ? ", " : "，") || t("changes.none");
}
