import { promises as fs } from "node:fs";
import path from "node:path";
import type { Store } from "./store.ts";
import type { Conflict, Content, FileChange, FileOp, PlanStep, Project, RestoreJournal, RestoreSummary, Scope, TurnRecord } from "./types.ts";
import { getLang, t } from "./i18n.ts";
import { atomicWrite, mkdirp, readContent, safeJoin, sha256 } from "./util.ts";

/** 分支（根→叶）上所有 entry id */
export function branchIds(entries: Array<{ id: string }>): Set<string> {
  return new Set(entries.map((e) => e.id));
}

/** 当前叶子下“已应用”的轮次 */
export function appliedTurns(turns: TurnRecord[], ids: Set<string>): TurnRecord[] {
  return turns.filter((t) => ids.has(t.userEntryId)).sort((a, b) => a.seq - b.seq);
}

export function projectByRel(scope: Scope, rel: string): Project | undefined {
  return scope.projects.find((p) => p.rel === rel);
}

export function stepsForTurn(turn: TurnRecord, kind: "undo" | "redo", scope: Scope): PlanStep[] {
  const steps: PlanStep[] = [];
  for (const pt of turn.projects) {
    const project = projectByRel(scope, pt.project);
    if (!project || pt.files.length === 0) continue;
    steps.push({ turnId: turn.id, seq: turn.seq, kind, project, files: pt.files });
  }
  return steps;
}

/** 从当前叶子到目标叶子需要执行的文件增量。 */
export function buildPlan(turns: TurnRecord[], fromIds: Set<string>, toIds: Set<string>, scope: Scope): PlanStep[] {
  const from = appliedTurns(turns, fromIds);
  const to = appliedTurns(turns, toIds);
  const toSet = new Set(to.map((t) => t.id));
  const fromSet = new Set(from.map((t) => t.id));
  const undo = from.filter((t) => !toSet.has(t.id)).sort((a, b) => b.seq - a.seq).flatMap((t) => stepsForTurn(t, "undo", scope));
  const redo = to.filter((t) => !fromSet.has(t.id)).sort((a, b) => a.seq - b.seq).flatMap((t) => stepsForTurn(t, "redo", scope));
  return [...undo, ...redo];
}

export function planHasFiles(steps: PlanStep[]): boolean {
  return steps.some((s) => s.files.length > 0);
}

interface ExpectedState {
  sha256: string | null;
  type: "file" | "symlink";
  mode?: number;
}

interface Op extends FileOp {
  expected: ExpectedState | null;
  writeHash: string | null;
}

function stateOf(content: Content, type: "file" | "symlink", mode?: number): ExpectedState | null {
  return content ? { sha256: content.sha256, type, mode } : null;
}

function writeState(op: FileOp): ExpectedState | null {
  return stateOf(op.write, op.type, op.mode);
}

function stepOps(step: PlanStep): Op[] {
  const ops: Op[] = [];
  for (const f of step.files) {
    const abs = safeJoin(step.project.root, f.path);
    const undo = step.kind === "undo";
    const write = undo ? f.before : f.after;
    const expectedContent = undo ? f.after : f.before;
    const expectedType = undo ? f.afterType : f.beforeType;
    const expectedMode = undo ? f.modeAfter : f.modeBefore;
    ops.push({
      project: step.project.rel,
      path: f.path,
      abs: abs ?? "",
      write,
      type: undo ? f.beforeType : f.afterType,
      mode: undo ? f.modeBefore : f.modeAfter,
      expected: stateOf(expectedContent, expectedType, expectedMode),
      writeHash: write?.sha256 ?? null,
    });
  }
  return ops;
}

async function currentState(abs: string): Promise<ExpectedState | null> {
  if (!abs) return null;
  const c = await readContent(abs);
  if (c.kind === "absent") return null;
  if (c.kind === "symlink") return { sha256: sha256(Buffer.from(c.target, "utf8")), type: "symlink" };
  return { sha256: sha256(c.data), type: "file", mode: c.mode };
}

function sameState(a: ExpectedState | null, b: ExpectedState | null): boolean {
  if (!a || !b) return a === b;
  if (a.sha256 !== b.sha256 || a.type !== b.type) return false;
  if (process.platform !== "win32" && a.type === "file" && a.mode !== undefined && b.mode !== undefined && a.mode !== b.mode) return false;
  return true;
}

function sameStateIgnoringMode(a: ExpectedState | null, b: ExpectedState | null): boolean {
  if (!a || !b) return a === b;
  return a.sha256 === b.sha256 && a.type === b.type;
}

export class RestoreConflictError extends Error {
  readonly conflicts: Conflict[];
  constructor(conflicts: Conflict[]) {
    super(describeConflicts(conflicts));
    this.name = "RestoreConflictError";
    this.conflicts = conflicts;
  }
}

function resolveOpAbs(op: FileOp, scope: Scope): string | null {
  const project = projectByRel(scope, op.project);
  return project ? safeJoin(project.root, op.path) : null;
}

/** 拒绝任何现存的符号链接祖先；根目录由 workspace 解析时已 realpath。 */
async function assertSafeParents(root: string, abs: string): Promise<void> {
  const parent = path.dirname(abs);
  const rel = path.relative(root, parent);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error(t("conflict.unsafe"));
  const rootStat = await fs.lstat(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error(t("conflict.unsafe"));
  let cur = root;
  for (const segment of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, segment);
    let st;
    try {
      st = await fs.lstat(cur);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
      throw error;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${t("conflict.unsafe")}: ${cur}`);
  }
}

/** 内容、类型、权限全部参与预检和连续轮次链式检查。 */
export async function checkSteps(steps: PlanStep[], scope: Scope): Promise<Conflict[]> {
  const groups = new Map<string, Op[]>();
  for (const s of steps) {
    for (const op of stepOps(s)) {
      const key = `${op.project}\x00${op.path}`;
      const group = groups.get(key);
      if (group) group.push(op);
      else groups.set(key, [op]);
    }
  }
  const conflicts: Conflict[] = [];
  for (const ops of groups.values()) {
    const first = ops[0];
    const abs = resolveOpAbs(first, scope);
    if (!abs) {
      conflicts.push({ project: first.project, path: first.path, reason: t("conflict.unsafe") });
      continue;
    }
    const cur = await currentState(abs);
    if (!sameState(cur, first.expected)) {
      const reason = cur?.type !== first.expected?.type
        ? t("conflict.typeMode")
        : cur?.sha256 !== first.expected?.sha256
          ? cur === null ? t("conflict.deleted") : t("conflict.modified")
          : t("conflict.typeMode");
      conflicts.push({ project: first.project, path: first.path, reason });
      continue;
    }
    for (let i = 0; i + 1 < ops.length; i++) {
      if (!sameState(writeState(ops[i]), ops[i + 1].expected)) {
        conflicts.push({ project: first.project, path: first.path, reason: t("conflict.chain") });
        break;
      }
    }
  }
  return conflicts;
}

export function describeConflicts(conflicts: Conflict[], limit = 10): string {
  const lines = conflicts.slice(0, limit).map((c) => `  ${c.project === "." ? "" : `${c.project}/`}${c.path}：${c.reason}`);
  if (conflicts.length > limit) lines.push(`  ${t("conflicts.more", { n: conflicts.length - limit })}`);
  return t("conflicts.header", { n: conflicts.length, lines: lines.join("\n") });
}

async function lstatOrNull(abs: string): Promise<import("node:fs").Stats | null> {
  try {
    return await fs.lstat(abs);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function applyOp(store: Store, op: FileOp, scope: Scope, allowAlreadyWritten = false): Promise<"restored" | "created" | "deleted" | "noop"> {
  const abs = resolveOpAbs(op, scope);
  if (!abs) throw new RestoreConflictError([{ project: op.project, path: op.path, reason: t("conflict.unsafe") }]);
  const project = projectByRel(scope, op.project)!;
  await assertSafeParents(project.root, abs);
  const cur = await currentState(abs);
  // checkout 等已验证的前序动作可能已经产生目标状态；仅此显式模式允许幂等跳过。
  if (allowAlreadyWritten && sameStateIgnoringMode(cur, writeState(op))) return "noop";
  if (!sameState(cur, op.expected ?? null)) {
    const reason = cur?.type !== op.expected?.type
      ? t("conflict.typeMode")
      : cur?.sha256 !== op.expected?.sha256
        ? cur === null ? t("conflict.deleted") : t("conflict.modified")
        : t("conflict.typeMode");
    throw new RestoreConflictError([{ project: op.project, path: op.path, reason }]);
  }

  if (op.write === null) {
    const st = await lstatOrNull(abs);
    if (!st) return "noop";
    if (st.isDirectory()) throw new Error(`${t("conflict.typeMode")}: ${abs}`);
    await fs.unlink(abs);
    return "deleted";
  }

  const data = await store.getBlob(op.write);
  if (sha256(data) !== op.write.sha256 || (op.write.size !== undefined && data.length !== op.write.size)) {
    throw new Error(`${t("restore.blobCorrupt")}: ${op.project}/${op.path}`);
  }
  const existing = await lstatOrNull(abs);
  const created = !existing;
  if (op.type === "symlink") {
    if (existing) {
      if (existing.isDirectory()) throw new Error(`${t("conflict.typeMode")}: ${abs}`);
      await fs.unlink(abs);
    }
    await mkdirp(path.dirname(abs));
    await fs.symlink(data.toString("utf8"), abs);
  } else {
    if (existing?.isDirectory()) throw new Error(`${t("conflict.typeMode")}: ${abs}`);
    if (existing?.isSymbolicLink()) await fs.unlink(abs);
    await atomicWrite(abs, data, op.mode);
  }
  return created ? "created" : "restored";
}

function journalOps(ops: FileOp[]): FileOp[] {
  // 绝对路径不进入持久化执行依据；恢复时由 scope 重新计算。
  return ops.map((op) => ({ ...op, abs: "" }));
}

async function applyOps(ops: Op[], scope: Scope, store: Store, options: { allowAlreadyWritten?: boolean }): Promise<RestoreSummary> {
  const persisted = journalOps(ops);
  const summary: RestoreSummary = { restored: 0, created: 0, deleted: 0, modes: 0, conflicts: [], unavailable: [] };
  await store.writeJournal({ version: 2, ops: persisted, done: 0 });
  for (let i = 0; i < ops.length; i++) {
    const kind = await applyOp(store, ops[i], scope, options.allowAlreadyWritten);
    await store.writeJournal({ version: 2, ops: persisted, done: i + 1 });
    if (kind === "restored") summary.restored++;
    else if (kind === "created") summary.created++;
    else if (kind === "deleted") summary.deleted++;
  }
  await store.clearJournal();
  return summary;
}

/** 全量预检 + 每项执行前重验；异常时保留 journal，调用方必须报告部分完成。 */
export async function applySteps(steps: PlanStep[], scope: Scope, store: Store, options: { allowAlreadyWritten?: boolean } = {}): Promise<RestoreSummary> {
  const ops: Op[] = steps.flatMap((s) => stepOps(s));
  let conflicts = await checkSteps(steps, scope);
  if (options.allowAlreadyWritten && conflicts.length) {
    const remaining: Conflict[] = [];
    for (const conflict of conflicts) {
      const op = ops.find((candidate) => candidate.project === conflict.project && candidate.path === conflict.path);
      const abs = op ? resolveOpAbs(op, scope) : null;
      if (!op || !abs || !sameStateIgnoringMode(await currentState(abs), writeState(op))) remaining.push(conflict);
    }
    conflicts = remaining;
  }
  if (conflicts.length) throw new RestoreConflictError(conflicts);
  return applyOps(ops, scope, store, options);
}

/** 轮前脏文件不计入本轮变更，但完整 Git 回退必须同时保护和重放。 */
export function preTurnDirtySteps(turn: TurnRecord, scope: Scope): PlanStep[] {
  const steps: PlanStep[] = [];
  for (const pt of turn.projects) {
    const project = projectByRel(scope, pt.project);
    const files = pt.preTurnDirtyFiles ?? [];
    if (project && files.length) steps.push({ turnId: turn.id, seq: turn.seq, kind: "undo", project, files });
  }
  return steps;
}

/**
 * checkout 后当前内容已经由 Git 动作改变，因此这里固定“动作完成时”的状态为执行条件，
 * 再把轮前快照写回。开始本函数后任何外部修改都会被逐项 expected 检查拒绝。
 */
export async function applyPreTurnDirtySteps(steps: PlanStep[], scope: Scope, store: Store): Promise<RestoreSummary> {
  const ops: Op[] = [];
  for (const op of steps.flatMap((s) => stepOps(s))) {
    const abs = resolveOpAbs(op, scope);
    ops.push({ ...op, abs: abs ?? "", expected: abs ? await currentState(abs) : null });
  }
  // expected 已固定为 checkout 后的实际状态；内容和类型相同但 mode 不同仍必须恢复权限。
  return applyOps(ops, scope, store, { allowAlreadyWritten: false });
}

export function describeSummary(s: RestoreSummary): string {
  return [t("summary.restored", { n: s.restored }), t("summary.created", { n: s.created }), t("summary.deleted", { n: s.deleted })].join(getLang() === "en" ? ", " : "，");
}

/** 显式恢复入口使用：重新绑定 scope、预检全部剩余项，并兼容“写入完成但 journal 未更新”的崩溃点。 */
export async function recoverJournal(store: Store, scope: Scope): Promise<RestoreSummary | null> {
  const journal = await store.readJournal();
  if (!journal) return null;
  if (journal.version !== 2) throw new Error(t("restore.legacyJournal"));
  const ops = journal.ops.map((op) => ({ ...op, abs: resolveOpAbs(op, scope) ?? "" }));
  // 回写时也清除旧绝对路径，避免其它版本或人工操作误用。
  journal.ops = journalOps(ops);

  const conflicts: Conflict[] = [];
  for (let i = journal.done; i < ops.length; i++) {
    const op = ops[i];
    const abs = resolveOpAbs(op, scope);
    if (!abs) {
      conflicts.push({ project: op.project, path: op.path, reason: t("conflict.unsafe") });
      continue;
    }
    const cur = await currentState(abs);
    if (sameState(cur, writeState(op))) continue; // 崩溃前已经写完，只需推进 journal
    if (!sameState(cur, op.expected ?? null)) conflicts.push({ project: op.project, path: op.path, reason: t("conflict.modified") });
  }
  if (conflicts.length) throw new RestoreConflictError(conflicts);

  const summary: RestoreSummary = { restored: 0, created: 0, deleted: 0, modes: 0, conflicts: [], unavailable: [] };
  for (; journal.done < journal.ops.length; journal.done++) {
    const op = ops[journal.done];
    const cur = await currentState(resolveOpAbs(op, scope)!);
    if (sameState(cur, writeState(op))) {
      await store.writeJournal(journal);
      continue;
    }
    const kind = await applyOp(store, op, scope);
    await store.writeJournal(journal);
    if (kind === "restored") summary.restored++;
    else if (kind === "created") summary.created++;
    else if (kind === "deleted") summary.deleted++;
  }
  await store.clearJournal();
  return summary;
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
