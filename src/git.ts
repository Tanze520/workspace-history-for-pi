/**
 * 只读 git 封装。本模块绝不执行会修改仓库的命令。
 * 写命令（reset --soft / checkout -f / update-index --index-info）只存在于 git-actions.ts。
 */
import { execFile } from "node:child_process";
import { splitNul } from "./util.ts";
import type { HeadInfo, IndexEntry, StatusEntry } from "./types.ts";

export interface GitResult {
  code: number;
  stdout: Buffer;
  stderr: Buffer;
}

export interface GitRunOptions {
  input?: Buffer;
  env?: Record<string, string>;
  timeoutMs?: number;
}

export class GitError extends Error {
  args: string[];
  code: number;
  stderr: string;
  constructor(args: string[], code: number, stderr: string) {
    super(`git ${args.join(" ")} failed (code ${code}): ${stderr.trim()}`);
    this.args = args;
    this.code = code;
    this.stderr = stderr;
  }
}

const BASE_ARGS = ["-c", "core.optionalLocks=false", "-c", "core.quotepath=false", "-c", "core.fsmonitor=false"];

export class GitRunner {
  private timeoutMs: number;
  private maxConcurrency: number;
  private running = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(timeoutMs: number, maxConcurrency = 8) {
    this.timeoutMs = timeoutMs;
    this.maxConcurrency = maxConcurrency;
  }

  configure(timeoutMs: number, maxConcurrency: number): void {
    this.timeoutMs = timeoutMs;
    this.maxConcurrency = Math.max(1, maxConcurrency);
  }

  private async acquire(): Promise<void> {
    while (this.running >= this.maxConcurrency) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.running++;
  }

  private release(): void {
    this.running--;
    const w = this.waiters.shift();
    if (w) w();
  }

  async run(cwd: string, args: string[], opts: GitRunOptions = {}): Promise<GitResult> {
    await this.acquire();
    try {
      const env = { ...process.env, ...opts.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };
      return await new Promise<GitResult>((resolve, reject) => {
        const child = execFile(
          "git",
          [...BASE_ARGS, ...args],
          { cwd, env, encoding: "buffer", maxBuffer: 256 * 1024 * 1024, timeout: opts.timeoutMs ?? this.timeoutMs },
          (error, stdout, stderr) => {
            if (error && typeof (error as { code?: unknown }).code !== "number") {
              reject(new GitError(args, 1, `${(error as Error).message}\n${Buffer.from(stderr).toString("utf8")}`));
              return;
            }
            const code = error ? ((error as { code?: unknown }).code as number) : 0;
            resolve({ code, stdout: Buffer.from(stdout), stderr: Buffer.from(stderr) });
          },
        );
        if (opts.input) child.stdin?.end(opts.input);
        else child.stdin?.end();
      });
    } finally {
      this.release();
    }
  }

  async checked(cwd: string, args: string[], opts: GitRunOptions = {}): Promise<GitResult> {
    const r = await this.run(cwd, args, opts);
    if (r.code !== 0) throw new GitError(args, r.code, r.stderr.toString("utf8"));
    return r;
  }

  // ---- 只读查询 ----

  async statusPorcelain(cwd: string, untrackedFiles: "all" | "normal" = "all"): Promise<StatusEntry[]> {
    const r = await this.checked(cwd, ["status", "--porcelain=v1", "-z", `--untracked-files=${untrackedFiles}`]);
    return parseStatusPorcelain(r.stdout);
  }

  /** 原始 `ls-files -s -z`（用于指纹与快照） */
  async indexRaw(cwd: string): Promise<Buffer> {
    const r = await this.checked(cwd, ["ls-files", "-s", "-z"]);
    return r.stdout;
  }

  async headInfo(cwd: string): Promise<HeadInfo> {
    const ref = (await this.run(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.toString("utf8").trim() || "HEAD";
    const sha = await this.revVerify(cwd, "HEAD");
    return { ref, sha };
  }

  /** `rev-parse -q --verify <rev>`；不存在返回 null */
  async revVerify(cwd: string, rev: string): Promise<string | null> {
    const r = await this.run(cwd, ["rev-parse", "-q", "--verify", rev]);
    const out = r.stdout.toString("utf8").trim();
    return r.code === 0 && /^[0-9a-f]{40,64}$/.test(out) ? out : null;
  }

  async catFile(cwd: string, spec: string): Promise<Buffer | null> {
    const r = await this.run(cwd, ["cat-file", "-p", spec]);
    return r.code === 0 ? r.stdout : null;
  }

  async catFileExists(cwd: string, spec: string): Promise<boolean> {
    const r = await this.run(cwd, ["cat-file", "-e", spec]);
    return r.code === 0;
  }

  async branchExists(cwd: string, ref: string): Promise<boolean> {
    const r = await this.run(cwd, ["rev-parse", "-q", "--verify", `refs/heads/${ref}`]);
    return r.code === 0;
  }

  async diffNameOnly(cwd: string, a: string, b: string): Promise<string[]> {
    const r = await this.run(cwd, ["diff", "--name-only", "-z", "--no-renames", a, b]);
    return r.code === 0 ? splitNul(r.stdout) : [];
  }

  async revListCount(cwd: string, range: string): Promise<number> {
    const r = await this.run(cwd, ["rev-list", "--count", range]);
    const n = parseInt(r.stdout.toString("utf8").trim(), 10);
    return r.code === 0 && Number.isFinite(n) ? n : 0;
  }

  async mergeCommitsCount(cwd: string, range: string): Promise<number> {
    const r = await this.run(cwd, ["rev-list", "--merges", "--count", range]);
    const n = parseInt(r.stdout.toString("utf8").trim(), 10);
    return r.code === 0 && Number.isFinite(n) ? n : 0;
  }

  /** 从 sha 可达、但不在任何远端引用上的提交 */
  async revListNotRemotes(cwd: string, sha: string): Promise<string[]> {
    const r = await this.run(cwd, ["rev-list", sha, "--not", "--remotes"]);
    return r.code === 0 ? r.stdout.toString("utf8").split("\n").map((s) => s.trim()).filter(Boolean) : [];
  }

  async isAncestor(cwd: string, a: string, b: string): Promise<boolean> {
    const r = await this.run(cwd, ["merge-base", "--is-ancestor", a, b]);
    return r.code === 0;
  }

  /** `git ls-tree <sha> -- <path>`：返回 { mode, type } 或 null */
  async lsTreeMode(cwd: string, sha: string, rel: string): Promise<{ mode: string; type: string } | null> {
    const r = await this.run(cwd, ["ls-tree", "-z", sha, "--", rel]);
    const first = splitNul(r.stdout)[0];
    if (r.code !== 0 || !first) return null;
    const meta = first.split("\t")[0] ?? "";
    const [mode, type] = meta.split(/\s+/);
    return mode && type ? { mode, type } : null;
  }

  async inProgress(cwd: string): Promise<string[]> {
    const names = ["MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"];
    const out: string[] = [];
    for (const name of names) {
      if (await this.revVerify(cwd, name)) out.push(name);
    }
    return out;
  }

  async stashSha(cwd: string): Promise<string | null> {
    return this.revVerify(cwd, "refs/stash");
  }

  async topLevel(cwd: string): Promise<string | null> {
    const r = await this.run(cwd, ["rev-parse", "--show-toplevel"]);
    const out = r.stdout.toString("utf8").trim();
    return r.code === 0 && out ? out : null;
  }

  async isInsideWorkTree(cwd: string): Promise<boolean> {
    const r = await this.run(cwd, ["rev-parse", "--is-inside-work-tree"]);
    return r.code === 0 && r.stdout.toString("utf8").trim() === "true";
  }

  /** `git diff --no-index`，退出码 1 表示有差异（正常） */
  async diffNoIndex(cwd: string, args: string[]): Promise<GitResult> {
    const r = await this.run(cwd, ["diff", "--no-index", "--no-color", "--no-ext-diff", ...args], {
      env: { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" },
    });
    return { code: r.code === 1 ? 0 : r.code, stdout: r.stdout, stderr: r.stderr };
  }
}

export function parseStatusPorcelain(buf: Buffer): StatusEntry[] {
  const tokens = splitNul(buf);
  const out: StatusEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.length < 3) continue;
    const x = tok[0];
    const y = tok[1];
    const p = tok.slice(3);
    const entry: StatusEntry = { x, y, path: p, untracked: x === "?" && y === "?", unmerged: "DDAUUDUADUAAUU".includes(x + y) && x !== "?" && x !== " " && x !== "!" };
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      entry.origPath = tokens[++i];
    }
    out.push(entry);
  }
  return out;
}

export function parseIndexEntries(buf: Buffer): IndexEntry[] {
  const out: IndexEntry[] = [];
  for (const tok of splitNul(buf)) {
    const tab = tok.indexOf("\t");
    if (tab < 0) continue;
    const [mode, sha, stage] = tok.slice(0, tab).split(" ");
    out.push({ mode, sha, stage: parseInt(stage ?? "0", 10) || 0, path: tok.slice(tab + 1) });
  }
  return out;
}
