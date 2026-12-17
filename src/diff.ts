import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GitRunner } from "./git.ts";
import type { Store } from "./store.ts";
import { getLang, t } from "./i18n.ts";
import { changeOrigin, type Content, type FileChange, type ProjectTurn } from "./types.ts";
import { previewText } from "./viewer-text.ts";

export interface FileDiffSummary {
  path: string;
  status: "added" | "deleted" | "modified" | "binary";
  added: number | null;
  removed: number | null;
  limited?: boolean;
  moreFiles?: boolean;
}

export interface TurnDiff {
  turnId: string;
  prompt: string;
  files: Array<{ project: string; file: FileChange; summary: FileDiffSummary }>;
}
type Entry = TurnDiff["files"][number];

export const MAX_PATCH_LINES = 4000;
// Input limits cover BOTH sides; summary limits are shared across ALL projects in one invocation.
export const DIFF_LIMITS = Object.freeze({
  fileBytes: 1024 * 1024, fileLines: 32_000,
  statBytes: 8 * 1024 * 1024, statLines: 100_000, paths: 256,
  patchBytes: 256 * 1024, numstatBytes: 1024,
});
const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";
const limitNote = (): string => getLang() === "en" ? "diff preview limit reached" : "超出差异预览预算";
class DiffLimit extends Error { constructor() { super(limitNote()); } }
interface Budget { bytes: number; lines: number }
interface Sides { before: Buffer | null; after: Buffer | null }

function sizeOf(ref: Content): number {
  if (ref === null) return 0;
  if (!ref || !Number.isSafeInteger(ref.size) || ref.size < 0 || typeof ref.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(ref.sha256)) {
    throw new Error("Invalid blob reference");
  }
  return ref.size;
}

function lineCount(data: Buffer, limit = Infinity): number {
  let count = data.length > 0 && data[data.length - 1] !== 10 ? 1 : 0;
  for (let i = data.indexOf(10); i !== -1 && count <= limit; i = data.indexOf(10, i + 1)) count++;
  return count;
}

async function loadSides(store: Store, f: FileChange, budget: Budget): Promise<Sides> {
  const bytes = sizeOf(f.before) + sizeOf(f.after);
  if (bytes > Math.min(DIFF_LIMITS.fileBytes, budget.bytes) || (bytes && !budget.lines)) throw new DiffLimit();
  budget.bytes -= bytes; // reserve before reading; failures and skipped work are not refunded
  let left = Math.min(DIFF_LIMITS.fileLines, budget.lines);
  const read = async (ref: Content): Promise<Buffer | null> => {
    if (!ref) return null;
    if (!left && ref.size) throw new DiffLimit();
    // Store verifies the digest and caps the physical read at the reserved ref.size.
    const data = await store.getBlob(ref);
    if (data.length !== ref.size) throw new Error("Blob size mismatch");
    const n = lineCount(data, left);
    budget.lines -= Math.min(n, budget.lines);
    if (n > left) throw new DiffLimit();
    left -= n;
    return data;
  };
  return { before: await read(f.before), after: await read(f.after) };
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wsfp-diff-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function diffSides(git: GitRunner, dir: string, sides: Sides, numstat: boolean): Promise<Buffer> {
  const operand = async (name: keyof Sides): Promise<string> => {
    const data = sides[name];
    if (data === null) return NULL_DEVICE;
    await fs.writeFile(path.join(dir, name), data);
    return name;
  };
  // Only these fixed filenames (or the null device) ever reach the filesystem or Git argv.
  const args = [numstat ? "--numstat" : "-U3", "--no-renames", "--no-textconv", "--", await operand("before"), await operand("after")];
  const maxBufferBytes = numstat ? DIFF_LIMITS.numstatBytes : DIFF_LIMITS.patchBytes;
  const r = await git.diffNoIndex(dir, args, { maxBufferBytes });
  if (r.code !== 0) throw new Error(r.stderr.toString("utf8", 0, 256).trim() || `git diff: ${r.code}`);
  if (r.stdout.length > maxBufferBytes) throw new DiffLimit();
  return r.stdout;
}

async function summarize(store: Store, git: GitRunner, projects: ProjectTurn[]): Promise<Entry[]> {
  return withTempDir(async (dir) => {
    const files: Entry[] = [];
    const budget = { bytes: DIFF_LIMITS.statBytes, lines: DIFF_LIMITS.statLines };
    for (const pt of projects) {
      for (const file of pt.files) {
        if (files.length === DIFF_LIMITS.paths) {
          files[files.length - 1].summary.moreFiles = true;
          return files;
        }
        const summary: FileDiffSummary = {
          path: file.path, status: !file.before ? "added" : !file.after ? "deleted" : file.binary ? "binary" : "modified",
          added: null, removed: null,
        };
        files.push({ project: pt.project, file, summary });
        if (file.beforeType === "symlink" || file.afterType === "symlink") continue;
        try {
          const sides = await loadSides(store, file, budget);
          const stat = await diffSides(git, dir, sides, true);
          if (!stat.length) { summary.added = summary.removed = 0; continue; }
          const match = /^(\d+|-)\t(\d+|-)\t/.exec(stat.toString("utf8"));
          if (match?.[1] === "-") summary.status = "binary";
          else if (match && match[2] !== "-") { summary.added = Number(match[1]); summary.removed = Number(match[2]); }
        } catch (error) {
          if (error instanceof DiffLimit) summary.limited = true;
          // Unknown counts, never synthetic +0/-0, for skipped, missing or unreadable blobs.
        }
      }
    }
    return files;
  });
}

export async function summarizeProjectTurn(store: Store, git: GitRunner, pt: ProjectTurn): Promise<FileDiffSummary[]> {
  return (await summarize(store, git, [pt])).map((entry) => entry.summary);
}

export async function summarizeTurn(store: Store, git: GitRunner, turn: { id: string; prompt: string; projects: ProjectTurn[] }): Promise<TurnDiff> {
  return { turnId: turn.id, prompt: turn.prompt, files: await summarize(store, git, turn.projects) };
}

const STATUS_KEY = {
  added: "diff.status.added", deleted: "diff.status.deleted", modified: "diff.status.modified", binary: "diff.status.binary",
} as const;

function modeChange(f: FileChange): string[] {
  if (f.modeBefore === undefined || f.modeAfter === undefined || f.modeBefore === f.modeAfter) return [];
  return [`old mode ${(0o100000 | f.modeBefore).toString(8)}`, `new mode ${(0o100000 | f.modeAfter).toString(8)}`];
}

export function fileLabel(entry: Entry, index: number): string {
  const s = entry.summary;
  const where = entry.project && entry.project !== "." ? `${previewText(entry.project, 512)}/` : "";
  const stat = s.limited ? ` (${limitNote()})` : s.status === "binary" || s.added === null ? "" : ` (+${s.added} -${s.removed})`;
  const more = s.moreFiles ? (getLang() === "en" ? " … (more files omitted)" : " …（更多文件已省略）") : "";
  const modes = modeChange(entry.file).map((line) => line.split(" ").at(-1));
  const mode = modes.length ? ` (${modes.join(" → ")})` : "";
  const origin = changeOrigin(entry.file);
  const tool = ` [${t(`origin.${origin}`)}${origin === "tool-matched" ? ` · Pi ${entry.file.tool}` : ""}]`;
  const ownership = entry.file.attribution === "shared" ? ` [${t("ownership.shared")}]` : "";
  return `${index + 1}. ${where}${previewText(entry.file.path, 512)}  [${t(STATUS_KEY[s.status])}]${stat}${mode}${tool}${ownership}${more}`;
}

/** Rewrite only Git's metadata, never hunk content that happens to look like a header. */
function patchLines(stdout: Buffer, file: FileChange): string[] {
  const name = previewText(file.path, 512);
  const old = file.before ? `a/${name}` : "/dev/null";
  const next = file.after ? `b/${name}` : "/dev/null";
  const total = lineCount(stdout);
  const notice = t("diff.truncated", { n: total });
  const noticeBytes = Buffer.byteLength(notice) + 1;
  const result: string[] = [];
  let bytes = 0, header = true;
  for (const raw of stdout.toString("utf8").split("\n", Math.min(total, MAX_PATCH_LINES))) {
    if (raw.startsWith("@@")) header = false;
    let line = previewText(raw, 4096);
    if (header) {
      if (raw.startsWith("diff --git ")) line = `diff --git a/${name} b/${name}`;
      else if (raw.startsWith("--- ")) line = `--- ${old}`;
      else if (raw.startsWith("+++ ")) line = `+++ ${next}`;
      else if (raw.startsWith("Binary files ")) line = `Binary files ${old} and ${next} differ`;
    }
    const hasMore = result.length + 1 < total;
    bytes += Buffer.byteLength(line) + 1;
    if ((hasMore && result.length + 1 === MAX_PATCH_LINES) || bytes + (hasMore ? noticeBytes : 0) > DIFF_LIMITS.patchBytes) {
      result.push(notice);
      break;
    }
    result.push(line);
  }
  return result;
}

export async function renderFilePatch(store: Store, git: GitRunner, entry: Entry): Promise<string[]> {
  const f = entry.file;
  try {
    const sides = await loadSides(store, f, { bytes: DIFF_LIMITS.fileBytes, lines: DIFF_LIMITS.fileLines });
    if (f.beforeType === "symlink" || f.afterType === "symlink") {
      const target = (data: Buffer | null) => data ? previewText(data.toString("utf8", 0, 4097), 1024) : t("diff.absent");
      return [t("diff.symlink", { path: previewText(f.path, 512) }), t("diff.linkBefore", { target: target(sides.before) }), t("diff.linkAfter", { target: target(sides.after) })];
    }
    const lines = await withTempDir(async (dir) => patchLines(await diffSides(git, dir, sides, false), f));
    const modes = modeChange(f);
    if (modes.length) lines.splice(lines[0]?.startsWith("diff --git ") ? 1 : 0, 0, ...modes);
    return lines;
  } catch (error) {
    return [t("diff.failed", { msg: previewText(error instanceof Error ? error.message : String(error), 256) })];
  }
}
