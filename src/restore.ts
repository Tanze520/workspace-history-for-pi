import { promises as fs } from "node:fs";
import path from "node:path";
import type { Store } from "./store.ts";
import type { Conflict, FileChange, FileOp, PlanStep, Project, RestoreJournal, RestoreSummary, Scope, TurnRecord } from "./types.ts";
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

/**
 * 从 fromIds（当前叶子）到 toIds（目标叶子）需要执行的文件步骤：
 * 反向撤销 appliedAt(from) \ appliedAt(to)，再正向重放 appliedAt(to) \ appliedAt(from)
 */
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

interface Op extends FileOp {
  expected: string | null;
  writeHash: string | null;
}

function stepOps(step: PlanStep, scope: Scope): Op[] {
  const ops: Op[] = [];
  for (const f of step.files) {
    const abs = safeJoin(step.project.root, f.path);
    const undo = step.kind === "undo";
    const write = undo ? f.before : f.after;
    ops.push({
      project: step.project.rel,
      path: f.path,
      abs: abs ?? "",
      write,
      type: undo ? f.beforeType : f.afterType,
      mode: undo ? f.modeBefore : f.modeAfter,
      expected: (undo ? f.after : f.before)?.sha256 ?? null,
      writeHash: write?.sha256 ?? null,
    });
  }
  void scope;
  return ops;
}

async function currentHash(abs: string): Promise<string | null> {
  if (!abs) return null;
  const c = await readContent(abs);
  if (c.kind === "absent") return null;
  if (c.kind === "symlink") return sha256(Buffer.from(c.target, "utf8"));
  return sha256(c.data);
}

/** 脏检查：每个文件的当前内容必须等于首步期望，且各步链式一致 */
export async function checkSteps(steps: PlanStep[], scope: Scope): Promise<Conflict[]> {
  const groups = new Map<string, Op[]>();
  for (const s of steps) {
    for (const op of stepOps(s, scope)) {
      const key = `${op.project}\x00${op.path}`;
      const g = groups.get(key);
      if (g) g.push(op);
      else groups.set(key, [op]);
    }
  }
  const conflicts: Conflict[] = [];
  for (const ops of groups.values()) {
    const first = ops[0];
    const cur = await currentHash(first.abs);
    if (cur !== first.expected) {
      conflicts.push({ project: first.project, path: first.path, reason: cur === null ? t("conflict.deleted") : t("conflict.modified") });
      continue;
    }
    for (let i = 0; i + 1 < ops.length; i++) {
      if (ops[i].writeHash !== ops[i + 1].expected) {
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

async function applyOp(store: Store, op: FileOp): Promise<"restored" | "created" | "deleted" | "noop"> {
  if (!op.abs) return "noop";
  if (op.write === null) {
    const st = await fs.lstat(op.abs).catch(() => null);
    if (!st) return "noop";
    if (st.isDirectory()) return "noop"; // 绝不递归删除目录
    await fs.unlink(op.abs);
    return "deleted";
  }
  const data = await store.getBlob(op.write);
  const existing = await fs.lstat(op.abs).catch(() => null);
  const created = !existing;
  if (op.type === "symlink") {
    if (existing) await fs.unlink(op.abs);
    await mkdirp(path.dirname(op.abs));
    await fs.symlink(data.toString("utf8"), op.abs);
  } else {
    if (existing?.isSymbolicLink()) await fs.unlink(op.abs);
    await atomicWrite(op.abs, data, op.mode);
  }
  return created ? "created" : "restored";
}

/** 先写 journal，再逐步应用；每完成一步更新 journal；全部完成后删除 */
export async function applySteps(steps: PlanStep[], scope: Scope, store: Store): Promise<RestoreSummary> {
  const ops: FileOp[] = steps.flatMap((s) => stepOps(s, scope));
  const summary: RestoreSummary = { restored: 0, created: 0, deleted: 0, modes: 0, conflicts: [], unavailable: [] };
  await store.writeJournal({ ops, done: 0 });
  for (let i = 0; i < ops.length; i++) {
    const kind = await applyOp(store, ops[i]);
    await store.writeJournal({ ops, done: i + 1 });
    if (kind === "restored") summary.restored++;
    else if (kind === "created") summary.created++;
    else if (kind === "deleted") summary.deleted++;
  }
  await store.clearJournal();
  return summary;
}

export function describeSummary(s: RestoreSummary): string {
  return [t("summary.restored", { n: s.restored }), t("summary.created", { n: s.created }), t("summary.deleted", { n: s.deleted })].join(getLang() === "en" ? ", " : "，");
}

/** 重启时续做残留的恢复 journal（幂等） */
export async function recoverJournal(store: Store): Promise<RestoreSummary | null> {
  const j = await store.readJournal();
  if (!j) return null;
  const summary: RestoreSummary = { restored: 0, created: 0, deleted: 0, modes: 0, conflicts: [], unavailable: [] };
  for (; j.done < j.ops.length; j.done++) {
    const kind = await applyOp(store, j.ops[j.done]);
    await store.writeJournal(j);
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
