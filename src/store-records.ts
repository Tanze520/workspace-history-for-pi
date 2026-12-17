import type { Ref, RestoreJournal, TurnRecord } from "./types.ts";
import { sha256 } from "./util.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true });
export const SHA = /^[a-f0-9]{64}$/;
export function decode(data: Uint8Array): string { return utf8.decode(data); }

function ref(value: Ref | null, out: Ref[]): void {
  if (value === null) return;
  if (!value || typeof value.sha256 !== "string" || !SHA.test(value.sha256) || !Number.isSafeInteger(value.size) || value.size < 0) {
    throw new Error("Invalid blob reference in store metadata");
  }
  out.push(value);
}

export function turnRefs(turn: TurnRecord): Ref[] {
  if (!turn || typeof turn.id !== "string" || !turn.id || !Array.isArray(turn.projects)) throw new Error("Invalid turn record");
  const out: Ref[] = [];
  for (const pt of turn.projects) {
    if (!pt || typeof pt.project !== "string" || !Array.isArray(pt.files) ||
      (pt.preTurnDirtyFiles !== undefined && !Array.isArray(pt.preTurnDirtyFiles))) throw new Error("Invalid project turn record");
    ref(pt.indexBefore, out);
    for (const list of [pt.files, pt.preTurnDirtyFiles ?? []]) {
      for (const f of list) {
        if (!f || typeof f.path !== "string") throw new Error("Invalid file change in turn record");
        ref(f.before, out);
        ref(f.after, out);
      }
    }
  }
  return out;
}

/** Destructive maintenance needs a recognised record, not just something a UI can label.
 * Keep the permissive historical reader separate; a partial/migrated schema pins its blobs. */
export function verifyGcTurn(t: TurnRecord, session: string): void {
  const strs = (v: unknown) => Array.isArray(v) && v.every(s => typeof s === "string");
  const count = (v: number) => Number.isSafeInteger(v) && v >= 0;
  const mode = (v?: number) => v === undefined || (Number.isSafeInteger(v) && v >= 0 && v <= 0o7777);
  const fail = () => { throw new Error(`Unrecognised or damaged turn metadata: ${session}/${t.id}`); };
  if (t.sessionId !== session || !count(t.seq) || [t.prompt, t.userEntryId, t.beforeLeafId, t.finalLeafId, t.startedAt, t.settledAt].some(s => typeof s !== "string") ||
      (t.aborted !== undefined && typeof t.aborted !== "boolean") ||
      (t.excluded !== undefined && !count(t.excluded)) ||
      (t.activity !== undefined && (!t.activity || typeof t.activity.epoch !== "string" || !/^[a-f0-9]{32}$/.test(t.activity.epoch) || !count(t.activity.seq))) ||
      (t.anchorVersion !== undefined && t.anchorVersion !== 2) || (t.canUndoConversation !== undefined && typeof t.canUndoConversation !== "boolean")) fail();
  for (const p of t.projects) {
    if ([p.headMoved, p.commitsPushed, p.stagingChanged, p.stashChanged].some(b => typeof b !== "boolean") ||
        !count(p.commitsCreated) || !count(p.mergesInRange) || [p.indexBeforeFp, p.indexAfterFp].some(s => typeof s !== "string") ||
        ![p.inProgressAfter, p.d0Paths, p.unavailablePaths].every(strs) || (p.createdCommitShas !== undefined && !strs(p.createdCommitShas)) ||
        (p.resetTarget != null && typeof p.resetTarget !== "string") ||
        (p.untrackedFiles !== undefined && !["all", "normal", "no"].includes(p.untrackedFiles)) ||
        [p.headBefore, p.headAfter].some(h => !h || typeof h.ref !== "string" || (h.sha !== null && typeof h.sha !== "string"))) fail();
    for (const files of [p.files, p.preTurnDirtyFiles ?? []]) {
      for (const f of files) if (!["snapshot", "absent", "headBefore", "index"].includes(f.beforeSource) ||
          (f.divergentBase !== undefined && f.divergentBase !== true) ||
          (f.attribution !== undefined && !["self", "shared", "unverified"].includes(f.attribution)) ||
          ![f.beforeType, f.afterType].every(s => s === "file" || s === "symlink") || !mode(f.modeBefore) || !mode(f.modeAfter) || typeof f.binary !== "boolean") fail();
    }
  }
}

const linkName = /^\.wsfp-restore-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const device = /^(?:0|[1-9][0-9]{0,19})$/;

/** The cursor can point at an unrecorded apply, or just past the last completed apply. */
export function validatePendingLink(j: RestoreJournal): void {
  const p = j.pendingLink;
  if (p === undefined) return;
  const invalid = () => new Error("Invalid restore journal pending link");
  if (!p || !j.txId || typeof j.txId !== "string" || j.txId.length > 256 || p.txId !== j.txId ||
      !(j.version === 2 && (j.phase === undefined || j.phase === "apply") ||
        j.version === 3 && (j.phase === "apply" || j.phase === "compensating")) ||
      !Number.isSafeInteger(p.index) || !j.ops[p.index] || (p.type !== "file" && p.type !== "symlink") ||
      typeof p.sha256 !== "string" || !SHA.test(p.sha256) ||
      typeof p.tmp !== "string" || !linkName.test(p.tmp) ||
      typeof p.dev !== "string" || !device.test(p.dev) || typeof p.ino !== "string" || !device.test(p.ino) || p.ino === "0" ||
      !Number.isInteger(p.mode) || p.mode < 0 || p.mode > 0o7777) throw invalid();
  const op = j.ops[p.index];
  const reverse = p.phase === "compensating";
  // An interrupted forward create keeps its original proof while compensation removes it.
  if (reverse) {
    if (j.phase !== "compensating" || (p.index !== j.done && p.index !== j.done - 1) || op.write !== null ||
        op.expected?.sha256 !== p.sha256 || op.expected.type !== p.type) throw invalid();
  } else if (p.phase !== "apply" || p.index !== j.done || op.expected !== null) throw invalid();
  const content = reverse ? op.rescue : op.write;
  const mode = reverse ? op.rescueMode : op.mode;
  if (!content || p.sha256 !== content.sha256 || p.type !== (reverse ? op.rescueType : op.type) ||
      (p.type === "file" && process.platform !== "win32" && p.mode !== (mode ?? 0o644))) throw invalid();
  const sibling = op.path.slice(0, op.path.lastIndexOf("/") + 1).toLowerCase() + p.tmp;
  if (j.ops.some((other) => other.project === op.project && other.path.toLowerCase() === sibling)) throw invalid();
}

export function journalRefs(j: RestoreJournal): Ref[] {
  if (!j || !Array.isArray(j.ops) || !Number.isSafeInteger(j.done) || j.done < 0 || j.done > j.ops.length ||
    (j.txId !== undefined && (typeof j.txId !== "string" || !j.txId || j.txId.length > 256))) throw new Error("Invalid restore journal");
  const out: Ref[] = [];
  if (j.fileTurn !== undefined && (!j.fileTurn || typeof j.fileTurn.id !== "string" || !j.fileTurn.id ||
    (j.fileTurn.kind !== "undo" && j.fileTurn.kind !== "redo"))) throw new Error("Invalid file history effect");
  for (const op of j.ops) {
    if (!op || typeof op.project !== "string" || typeof op.path !== "string" || !["file", "symlink"].includes(op.type)) throw new Error("Invalid restore journal operation");
    const m = (n?: number) => n === undefined || (Number.isSafeInteger(n) && n >= 0 && n <= 0o7777);
    const e = op.expected;
    if (!m(op.mode) || (e != null && ((e.sha256 !== null && (typeof e.sha256 !== "string" || !SHA.test(e.sha256))) ||
        !["file", "symlink"].includes(e.type) || !m(e.mode)))) throw new Error("Invalid restore journal precondition");
    ref(op.write, out); // expected.sha256 describes workspace contents, NOT a stored blob
    if (op.rescue !== undefined) ref(op.rescue, out);
  }
  validatePendingLink(j);
  return out;
}

export function parseJournal(bytes: Buffer, file: string): RestoreJournal {
  try { const j = JSON.parse(decode(bytes)) as RestoreJournal; journalRefs(j); return j; }
  catch (cause) { throw new Error(`Invalid restore journal: ${file}`, { cause }); }
}

export interface TurnHistory {
  turns: TurnRecord[];
  /** sha256 of the complete file, binding explicit repair to exactly what was inspected. */
  tail: { line: number; offset: number; digest: string; message: string } | null;
}

/** Only the last nonempty damaged line is recoverable. Never skip an interior bad record. */
export function parseTurns(data: Buffer, file: string): TurnHistory {
  const turns: TurnRecord[] = [];
  for (let start = 0, line = 1; start < data.length; line++) {
    const lf = data.indexOf(10, start);
    const end = lf === -1 ? data.length : lf;
    try {
      const text = decode(data.subarray(start, end));
      if (text.trim()) {
        const turn = JSON.parse(text) as TurnRecord;
        turnRefs(turn);
        turns.push(turn);
      }
    } catch (cause) {
      const message = `Invalid turn history ${file}:${line}`;
      if (data.subarray(end + 1).some((b) => ![9, 10, 13, 32].includes(b))) throw new Error(message, { cause });
      return { turns, tail: { line, offset: start, digest: sha256(data), message } };
    }
    start = end + 1;
  }
  return { turns, tail: null };
}

/** Do not silently forget references stored by an unrecognised/newer metadata format. */
export function additionalRefs(value: unknown, mark: (r: Ref) => void): void {
  if (!value || typeof value !== "object") return;
  if ("sha256" in value && "size" in value) {
    const refs: Ref[] = [];
    ref(value as Ref, refs);
    for (const r of refs) mark(r);
  }
  for (const child of Object.values(value)) additionalRefs(child, mark);
}
