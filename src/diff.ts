import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { GitRunner } from "./git.ts";
import type { Store } from "./store.ts";
import { t } from "./i18n.ts";
import type { FileChange, ProjectTurn } from "./types.ts";

export interface FileDiffSummary {
  path: string;
  status: "added" | "deleted" | "modified" | "binary";
  added: number | null;
  removed: number | null;
}

export const MAX_PATCH_LINES = 4000;

const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";

async function materialize(store: Store, dir: string, side: "a" | "b", rel: string, content: FileChange["before" | "after"]): Promise<string> {
  if (!content) return NULL_DEVICE;
  const abs = path.join(dir, side, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, await store.getBlob(content));
  return path.join(side, rel).split(path.sep).join("/");
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wsfp-diff-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** 每个文件的 +/- 行数（用 git diff --no-index --numstat 计算） */
export async function summarizeProjectTurn(store: Store, git: GitRunner, pt: ProjectTurn): Promise<FileDiffSummary[]> {
  return withTempDir(async (dir) => {
    const out: FileDiffSummary[] = [];
    for (const f of pt.files) {
      const status: FileDiffSummary["status"] = !f.before ? "added" : !f.after ? "deleted" : f.binary ? "binary" : "modified";
      if (f.beforeType === "symlink" || f.afterType === "symlink") {
        out.push({ path: f.path, status, added: null, removed: null });
        continue;
      }
      const a = await materialize(store, dir, "a", f.path, f.before);
      const b = await materialize(store, dir, "b", f.path, f.after);
      const r = await git.diffNoIndex(dir, ["--numstat", "--no-renames", "--", a, b]);
      if (r.code !== 0) {
        out.push({ path: f.path, status, added: null, removed: null });
        continue;
      }
      const line = r.stdout.toString("utf8").split("\n")[0] ?? "";
      const [added, removed] = line.split("\t");
      out.push({
        path: f.path,
        status: added === "-" ? "binary" : status,
        added: added === "-" ? null : parseInt(added ?? "0", 10) || 0,
        removed: removed === "-" ? null : parseInt(removed ?? "0", 10) || 0,
      });
    }
    return out;
  });
}

export interface TurnDiff {
  turnId: string;
  prompt: string;
  files: Array<{ project: string; file: FileChange; summary: FileDiffSummary }>;
}

export async function summarizeTurn(store: Store, git: GitRunner, turn: { id: string; prompt: string; projects: ProjectTurn[] }): Promise<TurnDiff> {
  const files: TurnDiff["files"] = [];
  for (const pt of turn.projects) {
    const summaries = await summarizeProjectTurn(store, git, pt);
    pt.files.forEach((file, i) => files.push({ project: pt.project, file, summary: summaries[i] }));
  }
  return { turnId: turn.id, prompt: turn.prompt, files };
}

const STATUS_KEY: Record<FileDiffSummary["status"], "diff.status.added" | "diff.status.deleted" | "diff.status.modified" | "diff.status.binary"> = {
  added: "diff.status.added",
  deleted: "diff.status.deleted",
  modified: "diff.status.modified",
  binary: "diff.status.binary",
};

export function fileLabel(entry: TurnDiff["files"][number], index: number): string {
  const s = entry.summary;
  const where = entry.project === "." ? "" : `${entry.project}/`;
  const stat = s.status === "binary" ? "" : s.added === null ? "" : ` (+${s.added} -${s.removed})`;
  return `${index + 1}. ${where}${entry.file.path}  [${t(STATUS_KEY[s.status])}]${stat}`;
}

/** 生成单个文件的补丁行（表头改写为 a/<path> b/<path>） */
export async function renderFilePatch(store: Store, git: GitRunner, entry: TurnDiff["files"][number]): Promise<string[]> {
  const f = entry.file;
  if (f.beforeType === "symlink" || f.afterType === "symlink") {
    return [
      t("diff.symlink", { path: f.path }),
      t("diff.linkBefore", { target: f.before ? (await store.getBlob(f.before)).toString("utf8") : t("diff.absent") }),
      t("diff.linkAfter", { target: f.after ? (await store.getBlob(f.after)).toString("utf8") : t("diff.absent") }),
    ];
  }
  return withTempDir(async (dir) => {
    const a = await materialize(store, dir, "a", f.path, f.before);
    const b = await materialize(store, dir, "b", f.path, f.after);
    const r = await git.diffNoIndex(dir, ["-U3", "--no-renames", "--", a, b]);
    if (r.code !== 0) return [t("diff.failed", { msg: r.stderr.toString("utf8").trim() })];
    const lines = r.stdout.toString("utf8").split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    return lines.length > MAX_PATCH_LINES ? [...lines.slice(0, MAX_PATCH_LINES), t("diff.truncated", { n: lines.length })] : lines;
  });
}
