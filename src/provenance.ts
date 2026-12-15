import type { Content, FileChange } from "./types.ts";

export type FileTool = "write" | "edit";
export interface ToolCall {
  id?: string;
  tool: FileTool;
  /** Used only at capture time to predict the result from the pre-call snapshot. */
  edits?: unknown;
  /** SHA-256 of the exact bytes expected from write or edit. */
  expectedHash?: string;
}

interface Sample {
  content: Content;
  type: "file" | "symlink";
  mode?: number;
}

interface Chain {
  first?: string;
  last?: string;
  pending?: Pick<ToolCall, "id" | "tool" | "expectedHash"> & { modeBefore?: number };
  tool?: FileTool;
  uncertain: boolean;
  mixed: boolean;
}

function fingerprint(content: Content, type: Sample["type"], mode?: number): string {
  return content === null ? "absent" : `${type}:${mode ?? ""}:${content.sha256}`;
}

/** One bounded chain per path per observation. Only continuous, completed calls can match.
 * A path match alone (including old ledger entries with just `tool`) is never evidence. */
export class ToolTrace {
  private readonly chains = new Map<string, Chain>();

  private chain(path: string): Chain {
    let chain = this.chains.get(path);
    if (!chain) {
      chain = { uncertain: false, mixed: false };
      this.chains.set(path, chain);
    }
    return chain;
  }

  start(path: string, call: ToolCall, sample: Sample): void {
    const c = this.chain(path);
    const before = fingerprint(sample.content, sample.type, sample.mode);
    if (c.pending || (c.last !== undefined && c.last !== before)) c.mixed = true;
    if (sample.type !== "file") c.uncertain = true;
    c.first ??= before;
    const { id, tool, expectedHash } = call;
    c.pending = { id, tool, expectedHash, modeBefore: sample.mode };
  }

  accepts(path: string, result: ToolCall): boolean {
    const pending = this.chains.get(path)?.pending;
    return !!pending && result.id === pending.id && result.tool === pending.tool;
  }

  invalidate(path: string): void {
    // Never allocate evidence for an orphan result or a path outside capture scope.
    const chain = this.chains.get(path);
    if (chain) {
      chain.uncertain = true;
      chain.pending = undefined;
    }
  }

  finish(path: string, result: ToolCall, sample: Sample): void {
    const c = this.chain(path), call = c.pending;
    if (!call || result.id !== call.id || result.tool !== call.tool || !sample.content || sample.type !== "file") {
      c.uncertain = true;
      return;
    }
    if (call.expectedHash === undefined) c.uncertain = true;
    else if (call.expectedHash !== sample.content.sha256) c.mixed = true;
    if (call.modeBefore !== undefined && call.modeBefore !== sample.mode) c.mixed = true;
    c.pending = undefined;
    c.tool = call.tool;
    c.last = fingerprint(sample.content, sample.type, sample.mode);
  }

  classify(path: string, file: FileChange): void {
    const c = this.chains.get(path);
    file.origin = "unknown";
    if (!c) return;
    if (c.mixed || (c.first !== undefined && c.first !== fingerprint(file.before, file.beforeType, file.modeBefore)) ||
        (c.last !== undefined && c.last !== fingerprint(file.after, file.afterType, file.modeAfter))) {
      file.origin = "mixed";
    } else if (c.tool && !c.uncertain && !c.pending) {
      file.tool = c.tool;
      file.origin = "tool-matched";
      file.proofVersion = 2;
    }
  }
}
