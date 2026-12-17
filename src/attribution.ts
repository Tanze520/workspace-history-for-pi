import path from "node:path";
import { t } from "./i18n.ts";
import { projectByRel } from "./restore.ts";
import type { Store } from "./store.ts";
import { changeOrigin, type FileChange, type PlanStep, type Scope, type TurnRecord } from "./types.ts";

/** Only the host's known read-only tools are exempt. Shell and extension tools may write. */
const readers = new Set(["read", "grep", "find", "ls"]);

export class TurnActivity {
  private window?: Awaited<ReturnType<Store["beginActivityWindow"]>>;
  private readonly targets = new Set<string>();
  private opaque = false;
  private failed = false;
  wrote = false;

  async begin(store: Store): Promise<void> {
    this.window = await store.beginActivityWindow();
  }

  tool(name: string): void {
    if (name !== "write" && name !== "edit" && !readers.has(name)) this.opaque = true;
  }

  async register(store: Store, absolute: string): Promise<void> {
    await store.trackFileActivity(absolute);
    this.targets.add(absolute);
  }

  async completed(store: Store, absolute: string): Promise<void> {
    this.wrote = true;
    if (!this.targets.has(absolute)) return;
    try { await store.recordFileActivity([absolute]); }
    catch (error) { this.failed = true; throw error; }
  }

  /** The workspace delta is evidence of changes, not evidence that this session made them. */
  async attribute(store: Store, scope: Scope, turn: TurnRecord): Promise<void> {
    if (!this.window || this.failed) throw new Error(t("ownership.gap"));
    const paths = new Map<FileChange, string>();
    for (const p of turn.projects) {
      const owner = projectByRel(scope, p.project);
      if (!owner) throw new Error(t("safe.scopeChanged"));
      for (const file of p.files) paths.set(file, path.resolve(owner.root, file.path));
    }
    const names = [...paths.values()];
    const evidence = await store.peerChangesSince(this.window, names);
    if (evidence.incomplete) throw new Error(t("ownership.gap"));
    const peer = new Set(evidence.conflicts);
    const concurrent = this.window.sessions > 0 || peer.size > 0 || (await store.fileActivity([])).sessions > 0;
    const possibleWrites: string[] = [];
    turn.activity = { epoch: this.window.epoch, seq: this.window.seq };
    let excluded = 0;
    for (const p of turn.projects) {
      const removed = new Set<string>();
      p.files = p.files.filter(file => {
        const absolute = paths.get(file)!;
        const own = this.targets.has(absolute);
        // Never import someone else's file as a recoverable snapshot. A read-only
        // turn must also reject changes from an editor with no cooperating lease.
        if (!own && (!this.opaque || peer.has(absolute))) {
          removed.add(file.path);
          excluded++;
          return false;
        }
        if (peer.has(absolute)) {
          file.attribution = "shared";
          file.origin = "mixed";
        } else if (own && changeOrigin(file) === "tool-matched") {
          file.attribution = "self";
        } else {
          if (concurrent) file.attribution = "unverified";
          if (!own) possibleWrites.push(absolute);
        }
        return true;
      });
      if (removed.size && p.preTurnDirtyFiles) p.preTurnDirtyFiles = p.preTurnDirtyFiles.filter(f => !removed.has(f.path));
    }
    if (excluded) turn.excluded = excluded;
    // This is veto evidence only, not a claim of authorship for a shell command.
    if (possibleWrites.length) await store.recordFileActivity(possibleWrites);
  }

  get readOnly(): boolean { return !this.opaque && !this.targets.size; }
}

export function restricted(turn: TurnRecord): boolean {
  return !!turn.excluded || turn.projects.some(p => p.files.some(f => f.attribution === "shared"));
}

export function ownershipSummary(turns: readonly TurnRecord[], external = 0): string {
  let self = 0, shared = 0, unknown = 0;
  for (const turn of turns) {
    external += turn.excluded ?? 0;
    for (const p of turn.projects) for (const f of p.files) {
      if (f.attribution === "shared") shared++;
      else if (f.attribution === "self") self++;
      else unknown++;
    }
  }
  return t("ownership.summary", { self, external, shared, unknown });
}

/** Check the original turn, not a mutable menu selection. Equal bytes do not rule out a later peer write. */
export async function assertOwnership(store: Store, turns: readonly TurnRecord[], steps: readonly PlanStep[]): Promise<void> {
  const groups = new Map<string, string[]>();
  for (const step of steps) {
    const names = groups.get(step.turnId) ?? [];
    for (const f of step.files) {
      if (f.attribution === "shared") throw new Error(t("ownership.blocked"));
      names.push(path.resolve(step.project.root, f.path));
    }
    groups.set(step.turnId, names);
  }
  for (const [id, names] of groups) {
    const turn = turns.find(t => t.id === id);
    if (!turn) throw new Error(t("ownership.gap"));
    if (!turn.activity) continue; // Pre-ledger records still require the original anchor and content checks.
    const result = await store.peerChangesSince(turn.activity, names, true);
    if (result.incomplete) throw new Error(t("ownership.gap"));
    if (result.conflicts.length) throw new Error(t("ownership.superseded", { n: result.conflicts.length }));
  }
}
