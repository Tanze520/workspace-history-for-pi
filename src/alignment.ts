import path from "node:path";
import { t } from "./i18n.ts";
import { fileName, type Observation, type Undone } from "./history.ts";
import { matchesSnapshot, projectByRel } from "./restore.ts";
import { type FileChange, ROOT_FILES_REL, type Scope, type Settings, type TurnRecord } from "./types.ts";
import { checkProject } from "./workspace.ts";
import type { GitRunner } from "./git.ts";

interface History {
  turns: TurnRecord[];
  observations: Observation[];
  undone: Undone;
  settings: Settings;
}

interface Expected {
  project: string;
  file: FileChange;
  before: boolean;
}

export interface AlignmentReport {
  matched: number;
  checkedPaths: string[];
  changed: string[];
  unknown: string[];
  incomplete: boolean;
}

export function requiresReview(report: AlignmentReport): boolean {
  return report.incomplete || report.unknown.length > 0 || report.changed.length > 0;
}

export function alignmentSummary(report: AlignmentReport): string {
  return [
    t("alignment.report", { ok: report.matched, changed: report.changed.length, unknown: report.unknown.length }),
    (report.incomplete || report.unknown.length) && t("alignment.incomplete"),
    ...report.changed.slice(0, 8).map(name => "! " + JSON.stringify(name)),
    ...report.unknown.slice(0, 8).map(name => "? " + JSON.stringify(name)),
  ].filter(Boolean).join("\n");
}

/** The first preimage describes a path before any recorded branch touched it.
 * Only applied changes on the selected branch supersede that baseline. */
function expectedFiles(st: History, ids: Set<string>, filter?: Set<string>): Map<string, Expected> {
  const expected = new Map<string, Expected>();
  for (const turn of [...st.turns].sort((a, b) => a.seq - b.seq)) {
    if (turn.anchorVersion !== 2) continue;
    const onBranch = ids.has(turn.userEntryId) && ids.has(turn.finalLeafId);
    for (const { project, files } of turn.projects) for (const file of files) {
      const key = fileName(project, file.path);
      if (filter && !filter.has(key)) continue;
      const applied = onBranch && !st.undone.get(turn.id)?.has(key);
      if (applied || !expected.has(key)) expected.set(key, { project, file, before: !applied });
    }
  }
  return expected;
}

function differentBase(file: FileChange, ref: Expected): boolean {
  const old = ref.file;
  const content = ref.before ? old.before : old.after;
  if (content?.sha256 !== file.before?.sha256) return true;
  if (!content) return false;
  const mode = ref.before ? old.modeBefore : old.modeAfter;
  return (ref.before ? old.beforeType : old.afterType) !== file.beforeType ||
    (file.beforeType === "file" && process.platform !== "win32" && (mode ?? 0o644) !== (file.modeBefore ?? 0o644));
}

/** Navigation itself only marks paths. Never read the worktree or move the Pi leaf here. */
export class Alignment {
  private readonly watched = new Set<string>();
  private readonly gaps = new Set<string>();
  get pending(): boolean { return this.watched.size !== 0 || this.gaps.size !== 0; }
  private lastCheckClean = false;
  get needsCheck(): boolean { return this.pending && !this.lastCheckClean; }

  /** A clean manual check dismisses the badge, not the pre-write checks. */
  inspected(report: AlignmentReport): void {
    this.lastCheckClean = !requiresReview(report);
    for (const name of report.changed) this.watched.add(name);
    for (const name of report.unknown) this.watched.add(name);
  }

  track(st: History, from: Set<string> | undefined, to: Set<string>): void {
    this.lastCheckClean = false;
    // On reopen there is no reliable file cursor. Reconstruct candidates lazily
    // from retained history, not from a session configuration or a timestamp.
    const crossed = (id: string) => !from || from.has(id) !== to.has(id);
    for (const turn of st.turns) {
      if (!crossed(turn.finalLeafId) && !crossed(turn.userEntryId)) continue;
      if (turn.anchorVersion !== 2 || turn.coverage === "partial" || !turn.projects.length) {
        if (!to.has(turn.finalLeafId)) this.gaps.add(turn.id);
        else this.gaps.delete(turn.id);
      }
      for (const p of turn.projects) for (const f of p.files) this.watched.add(fileName(p.project, f.path));
    }
    for (const o of st.observations) if ((o.status === "partial" || o.status === "failed") && crossed(o.finalLeafId)) {
      if (!to.has(o.finalLeafId)) this.gaps.add(o.id);
      else this.gaps.delete(o.id);
    }
  }

  /** Keep actual file preimages intact, even when the conversation came from another branch. */
  noteBasis(st: History, ids: Set<string>, turn: TurnRecord): void {
    if (!this.watched.size) return;
    const expected = expectedFiles(st, ids, this.watched);
    for (const p of turn.projects) for (const file of p.files) {
      const ref = expected.get(fileName(p.project, file.path));
      if (ref && differentBase(file, ref)) file.divergentBase = true;
    }
  }

  /** Unknown paths are not matches. Reuse the restore engine's path, identity and mode checks. */
  async inspect(st: History, ids: Set<string>, scope: Scope, git: GitRunner, all = false): Promise<AlignmentReport> {
    const report: AlignmentReport = { matched: 0, checkedPaths: [], changed: [], unknown: [], incomplete: this.gaps.size > 0 };
    if (!all && !this.pending) return report;
    if (all && (st.turns.some(t => t.anchorVersion !== 2 || t.coverage === "partial" || !t.projects.length) ||
      st.observations.some(o => o.status === "partial" || o.status === "failed"))) report.incomplete = true;
    const expected = expectedFiles(st, ids, all ? undefined : this.watched);
    const paths = all ? new Set([...this.watched, ...expected.keys()]) : this.watched;
    const checked = new Set<string>();
    const { maxPathsPerTurn, maxTurnBytes, maxFileBytes, turnTimeoutMs } = st.settings;
    const deadline = Date.now() + turnTimeoutMs;
    let left = maxTurnBytes, count = 0;
    for (const name of paths) {
      const ref = expected.get(name);
      if (!ref || ++count > maxPathsPerTurn || Date.now() >= deadline) { report.unknown.push(name); continue; }
      const { project, file, before } = ref;
      const size = (before ? file.before : file.after)?.size ?? 0;
      if (size > left || size > maxFileBytes) { report.unknown.push(name); continue; }
      left -= size;
      try {
        const p = projectByRel(scope, project);
        if (!p) { report.unknown.push(name); continue; }
        if (project !== ROOT_FILES_REL && !checked.has(project)) {
          await checkProject(scope, p, git);
          checked.add(project);
        }
        if (await matchesSnapshot(scope, project, file, before)) report.matched++;
        else report.changed.push(name);
        report.checkedPaths.push(path.resolve(p.root, file.path));
      } catch { report.unknown.push(name); }
    }
    return report;
  }
}
