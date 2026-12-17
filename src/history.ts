import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { t } from "./i18n.ts";
import { appliedTurns } from "./restore.ts";
import { changeOrigin, turnHasChanges, type FileChange, type RedoItem, type TurnRecord, type UndoMode } from "./types.ts";

export const COVERAGE = "wsfp:coverage";
/** Capture completeness and agent interruption are independent. */
export interface Observation {
  id: string;
  seq: number;
  status: "failed" | "partial" | "empty" | "external";
  excluded?: number;
  aborted?: boolean;
  userEntryId: string;
  finalLeafId: string;
  prompt: string;
  conversation: boolean;
}

export function isObservation(data: unknown): data is Observation {
  const o = data as Partial<Observation> | undefined;
  return !!o && typeof o.id === "string" && Number.isSafeInteger(o.seq) && (o.status === "failed" || o.status === "partial" || o.status === "empty" || o.status === "external") &&
    (o.excluded === undefined || (Number.isSafeInteger(o.excluded) && o.excluded >= 0)) &&
    (o.aborted === undefined || typeof o.aborted === "boolean") &&
    typeof o.userEntryId === "string" && typeof o.finalLeafId === "string" && typeof o.prompt === "string" && typeof o.conversation === "boolean";
}

export function conversationRecord(o: Observation, sessionId: string): TurnRecord {
  return { ...o, sessionId, projects: [], anchorVersion: 2, canUndoConversation: o.conversation, beforeLeafId: "", startedAt: "", settledAt: "" };
}

export function fileName(project: string, name: string): string {
  return !project || project === "." ? name : `${project}/${name}`;
}

export function pathsOf(turn: TurnRecord): string[] {
  return turn.projects.flatMap((p) => p.files.map((f) => fileName(p.project, f.path)));
}

/** File-only undo leaves the turn on the conversation branch, so remember which paths no longer apply. */
export type Undone = Map<string, Set<string>>;
interface History {
  turns: TurnRecord[];
  observations: Observation[];
  undone: Undone;
  redo: RedoItem[];
}

const modes: UndoMode[] = ["files", "conv", "files+conv", "files+conv+git"];
const strings = (a: unknown): a is string[] => Array.isArray(a) && a.every((v) => typeof v === "string");

/** Read legacy redo arrays as well as v2 markers, which track undone paths separately from redo eligibility. */
export function loadHistory(data: unknown, turns: TurnRecord[]): Pick<History, "undone" | "redo"> {
  const undone: Undone = new Map();
  const saved = data as { version?: unknown; redo?: unknown; undone?: unknown } | undefined;
  const list = saved?.version === 2 ? saved.redo : data;
  const redo: RedoItem[] = [];
  if (Array.isArray(list)) for (const entry of list) {
    if (!entry || typeof entry.turnId !== "string" || !modes.includes(entry.mode) ||
        !(entry.originLeaf === null || typeof entry.originLeaf === "string") ||
        (entry.paths !== undefined && (entry.mode !== "files" || !strings(entry.paths) || !entry.paths.length))) continue;
    redo.push({ ...entry });
  }
  if (saved?.version === 2) {
    if (!Array.isArray(saved.undone)) throw new Error(t("safe.selection"));
    for (const row of saved.undone) {
      if (!Array.isArray(row) || typeof row[0] !== "string" || !strings(row[1])) throw new Error(t("safe.selection"));
      undone.set(row[0], new Set(row[1]));
    }
  } else {
    for (const item of redo) {
      const turn = turns.find((tp) => tp.id === item.turnId);
      if (turn && item.mode === "files") undone.set(turn.id, new Set(pathsOf(turn)));
    }
  }
  return { redo, undone };
}

/** Use the last file state in session append order, never the state at a historical leaf. */
export function restoreApplicationState(latest: unknown, canRedo: boolean, turns: TurnRecord[]): Pick<History, "undone" | "redo"> {
  const state = loadHistory(latest, turns);
  if (!canRedo) state.redo = [];
  return state;
}

export function saveHistory(st: History) {
  const redo = st.redo.map((item) => ({ ...item }));
  if (!st.undone.size) return redo;
  return { version: 2, redo, undone: Array.from(st.undone, ([id, paths]) => [id, [...paths]]) };
}

export function markFiles(st: History, turn: TurnRecord, undone: boolean): void {
  const paths = st.undone.get(turn.id) ?? new Set<string>();
  for (const name of pathsOf(turn)) {
    if (undone) paths.add(name);
    else paths.delete(name);
  }
  if (paths.size) st.undone.set(turn.id, paths);
  else st.undone.delete(turn.id);
}

export function subset(turn: TurnRecord, keep: (path: string, project: string, file: FileChange) => boolean): TurnRecord {
  const projects = turn.projects.map((p) => ({ ...p, files: p.files.filter((f) => keep(fileName(p.project, f.path), p.project, f)) }))
    .filter((p) => p.files.length);
  return { ...turn, projects };
}

export function redoTurn(st: History & { sessionId: string }, item: RedoItem): TurnRecord | undefined {
  const turn = st.turns.find((tp) => tp.id === item.turnId);
  if (!turn && item.mode === "conv") {
    const o = st.observations.find((entry) => entry.id === item.turnId && entry.conversation);
    return o && conversationRecord(o, st.sessionId);
  }
  if (!turn || !item.paths) return turn;
  const paths = new Set(item.paths);
  const part = subset(turn, (name) => paths.has(name));
  if (!paths.size || pathsOf(part).length !== item.paths.length) throw new Error(t("safe.selection"));
  return part;
}

export function matchedSubset(turn: TurnRecord): TurnRecord {
  return subset(turn, (_path, _project, file) => changeOrigin(file) === "tool-matched");
}

/**
 * File selection is not permission to skip conversation turns. Every later
 * trigger must have a unique, complete boundary on this branch, including
 * turns whose files were already undone. Never infer absence from a gap.
 */
export function earlierUndoSource(st: History, target: TurnRecord, branch: SessionEntry[], leaf: string | null): TurnRecord | Observation | undefined {
  if (target.finalLeafId === leaf) return undefined;
  const positions = new Map(branch.map((entry, i) => [entry.id, i]));
  const start = positions.get(target.finalLeafId);
  if (start === undefined) throw new Error(t("undo.unverified"));
  const records = new Map<string, TurnRecord | Observation>();
  for (const record of [...st.turns, ...st.observations]) {
    if ((positions.get(record.finalLeafId) ?? -1) <= start) continue;
    if (records.has(record.userEntryId)) throw new Error(t("undo.unverified"));
    records.set(record.userEntryId, record);
  }

  let current: TurnRecord | Observation = target;
  let end = start;
  for (let i = start + 1; i < branch.length; i++) {
    const entry = branch[i];
    if (entry.type !== "custom_message" && !(entry.type === "message" && entry.message.role === "user")) continue;
    const record = records.get(entry.id);
    if (!record || i <= end || record.seq <= current.seq) throw new Error(t("undo.unverified"));
    if ("status" in record ? record.status !== "empty" :
      record.anchorVersion !== 2 || record.coverage === "partial" || !turnHasChanges(record)) {
      throw new Error(t("safe.gap", { seq: record.seq }));
    }
    current = record;
    end = positions.get(record.finalLeafId)!;
    if (end < i) throw new Error(t("undo.unverified"));
  }
  if (current.finalLeafId !== leaf) throw new Error(t("undo.unverified"));
  return current;
}

/** Never search older turns for a matching selector: a typo must not change the target turn. */
export function undoTarget(st: History, ids: Set<string>, filesOnly: boolean, flags: ReturnType<typeof parseFlags>): TurnRecord | undefined {
  const gap = st.observations.filter((o) => o.status !== "empty" && ids.has(o.finalLeafId)).reduce((n, o) => Math.max(n, o.seq), -1);
  for (const turn of appliedTurns(st.turns, ids).reverse()) {
    if (turn.seq <= gap) break;
    if (turn.anchorVersion !== 2 || !turnHasChanges(turn)) throw new Error(t("safe.gap", { seq: turn.seq }));
    const omitted = st.undone.get(turn.id);
    const shared = turn.projects.some(p => p.files.some(f => f.attribution === "shared"));
    if (!filesOnly && !omitted?.size && !shared) return turn;
    const remaining = subset(turn, (path, _project, file) => !omitted?.has(path) && file.attribution !== "shared");
    if (!remaining.projects.length) {
      if (shared && !filesOnly) return remaining; // Conversation-only navigation remains possible.
      if (shared || turn.excluded) throw new Error(t("ownership.blocked"));
      if (turn.coverage === "partial") throw new Error(t("safe.gap", { seq: turn.seq }));
      continue;
    }
    const eligible = flags.safeOnly ? matchedSubset(remaining) : remaining;
    const selected = flags.path || flags.project
      ? subset(eligible, (name, project) => flags.path ? name === flags.path : project === flags.project)
      : eligible;
    if (!selected.projects.length) throw new Error(t("safe.selection"));
    return selected;
  }
  if (gap >= 0) {
    const external = st.observations.some(o => o.seq === gap && o.status === "external" && ids.has(o.finalLeafId));
    throw new Error(t(external ? "ownership.external" : "safe.gap", { seq: gap }));
  }
  return undefined;
}

export function parseFlags(args: string) {
  const toks = args.trim().split(/\s+/).filter(Boolean);
  const filesOnly = toks.includes("--files-only"), convOnly = toks.includes("--conv-only"), withConversation = toks.includes("--with-conversation"), git = toks.includes("--git");
  const dryRun = toks.includes("--dry-run"), safeOnly = toks.includes("--safe-only"), allowMixed = toks.includes("--allow-mixed");
  const apply = toks.find((s) => s.startsWith("--apply="))?.slice(8);
  const path = toks.find((s) => s.startsWith("--path="))?.slice(7);
  const project = toks.find((s) => s.startsWith("--project="))?.slice(10);
  const request: UndoMode | undefined = git ? "files+conv+git" : withConversation ? "files+conv" : filesOnly ? "files" : convOnly ? "conv" : undefined;
  const valid = new Set(toks.map((s) => s.split("=", 1)[0])).size === toks.length &&
    [filesOnly, convOnly, withConversation || git].filter(Boolean).length <= 1 &&
    (apply === undefined || /^[0-9a-f]{64}$/.test(apply)) &&
    (!safeOnly || filesOnly) && (!allowMixed || (filesOnly && !safeOnly && !!apply)) &&
    (path === undefined && project === undefined || filesOnly && !!(path || project) && !(path !== undefined && project !== undefined)) &&
    (!dryRun || (!convOnly && !withConversation && !git && apply === undefined)) &&
    toks.every((s) => ["--files-only", "--conv-only", "--with-conversation", "--git", "--dry-run", "--safe-only", "--allow-mixed"].includes(s) || /^--(?:apply|path|project)=/.test(s));
  return { filesOnly, convOnly, withConversation, git, dryRun, apply, valid, path, project, request, safeOnly, allowMixed };
}
