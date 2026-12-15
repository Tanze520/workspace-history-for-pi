/**
 * Shared Git runner and read-only repository queries. The runner accepts arbitrary Git arguments;
 * only git-actions.ts requests repository writes, and checkout is never forced.
 */
import { spawn } from "node:child_process";
import { exactText as decode } from "./capture-io.ts";
import type { HeadInfo, IndexEntry, StatusEntry, UntrackedFiles } from "./types.ts";

export interface GitResult {
  code: number;
  stdout: Buffer;
  stderr: Buffer;
}

export interface GitRunOptions {
  input?: Buffer;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Combined stdout + stderr, never raises the runner's configured limit. */
  maxBufferBytes?: number;
}

export class GitError extends Error {
  args: string[];
  code: number;
  stderr: string;
  constructor(args: string[], code: number, stderr: string) {
    super(`git ${args.join(" ").slice(0, 512)} failed (code ${code}): ${stderr.trim().slice(0, 2048)}`);
    this.args = args;
    this.code = code;
    this.stderr = stderr;
  }
}

const BASE_ARGS = ["-c", "core.optionalLocks=false", "-c", "core.quotepath=false", "-c", "core.fsmonitor=false"];
const DEFAULT_GIT_OUTPUT = 16 * 1024 * 1024;

function integer(value: number, minimum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum) throw new RangeError(`Expected integer >= ${minimum}, got ${value}`);
  return value;
}

class Slots {
  limit = 8;
  private running = 0;
  private readonly queue = new Set<() => void>();

  acquire(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.running < this.limit) {
      this.running++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const grant = () => {
        signal?.removeEventListener("abort", abort);
        this.running++;
        resolve();
      };
      const abort = () => { this.queue.delete(grant); reject(signal!.reason); };
      this.queue.add(grant);
      signal?.addEventListener("abort", abort, { once: true });
    });
  }

  drain(): void {
    while (this.running < this.limit && this.queue.size) {
      const grant = this.queue.values().next().value!;
      this.queue.delete(grant);
      grant();
    }
  }

  release(): void { this.running--; this.drain(); }
}

export class GitRunner {
  private timeoutMs = 30000;
  private maxOutput = DEFAULT_GIT_OUTPUT;
  private forkLimit = Infinity;
  private readonly slots = new Slots();
  private signal?: AbortSignal;

  constructor(timeoutMs = 30000, maxConcurrency = 8, maxGitOutputBytes = DEFAULT_GIT_OUTPUT) {
    this.configure(timeoutMs, maxConcurrency, maxGitOutputBytes);
  }

  configure(timeoutMs = 30000, maxConcurrency = 8, maxGitOutputBytes = DEFAULT_GIT_OUTPUT): void {
    this.timeoutMs = integer(timeoutMs, 1);
    this.maxOutput = integer(maxGitOutputBytes, 1);
    this.slots.limit = Math.max(1, integer(maxConcurrency, 0));
    this.slots.drain();
  }

  /** Share slots (and any query overrides), not cancellation, with the parent runner. */
  fork(signal: AbortSignal, maxGitOutputBytes = this.maxOutput): GitRunner {
    const fork: GitRunner = Object.create(this);
    fork.signal = this.signal ? AbortSignal.any([this.signal, signal]) : signal;
    fork.forkLimit = Math.min(this.forkLimit, integer(maxGitOutputBytes, 1));
    return fork;
  }

  async run(cwd: string, args: string[], opts: GitRunOptions = {}): Promise<GitResult> {
    const cap = Math.min(this.maxOutput, this.forkLimit, integer(opts.maxBufferBytes ?? this.maxOutput, 0));
    const signal = this.signal;
    await this.slots.acquire(signal);
    try {
      signal?.throwIfAborted();
      const env: NodeJS.ProcessEnv = { ...process.env };
      // An editor launched by another repo's hook must not observe that repo's index/tree.
      for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE"]) delete env[key];
      Object.assign(env, opts.env, { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" });
      return await new Promise<GitResult>((resolve, reject) => {
        const group = process.platform !== "win32";
        const child = spawn("git", [...BASE_ARGS, ...args], { cwd, env, detached: group, stdio: "pipe", windowsHide: true });
        const stdout: Buffer[] = [], stderr: Buffer[] = [];
        let size = 0;
        let failure: Error | undefined;
        const stop = (error: Error) => {
          if (failure) return;
          failure = error;
          // Filters/helpers may outlive git and keep its output pipes open.
          if (child.pid) {
            try { if (group) process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); } catch { /* already exited */ }
          }
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
        };
        const collect = (chunks: Buffer[], chunk: Buffer) => {
          if (failure) return;
          if (chunk.length > cap - size) { stop(new GitError(args, 1, `maxGitOutputBytes/maxBufferBytes exceeded (${cap} bytes)`)); return; }
          size += chunk.length;
          chunks.push(chunk);
        };
        const abort = () => stop(signal!.reason instanceof Error ? signal!.reason : new Error("Git command cancelled"));
        const ms = opts.timeoutMs ?? this.timeoutMs;
        const timer = setTimeout(() => stop(new GitError(args, 1, `timeout (${ms} ms)`)), ms);
        signal?.addEventListener("abort", abort, { once: true });
        child.stdout.on("data", (b: Buffer) => collect(stdout, b));
        child.stderr.on("data", (b: Buffer) => collect(stderr, b));
        child.stdout.on("error", stop);
        child.stderr.on("error", stop);
        child.on("error", (e) => stop(new GitError(args, 1, e.message)));
        // Keep a listener until close: even end() with no payload can race an early exit.
        let inputError: Error | undefined;
        child.stdin.on("error", (e) => { inputError = e; });
        child.on("close", (code, sig) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          if (failure) { reject(failure); return; }
          if (code === null) { reject(new GitError(args, 1, `terminated by ${sig}`)); return; }
          if (inputError && code === 0 && opts.input?.length) { reject(new GitError(args, 1, inputError.message)); return; }
          const err = Buffer.concat(stderr);
          // Capture rejects even successful commands with warnings, such as unreadable directories.
          if (signal && code === 0 && err.length) { reject(new GitError(args, code, err.toString("utf8"))); return; }
          resolve({ code, stdout: Buffer.concat(stdout), stderr: err });
        });
        child.stdin.end(opts.input);
      });
    } finally { this.slots.release(); }
  }

  async checked(cwd: string, args: string[], opts: GitRunOptions = {}): Promise<GitResult> {
    const r = await this.run(cwd, args, opts);
    if (r.code !== 0) throw new GitError(args, r.code, r.stderr.toString("utf8"));
    return r;
  }

  // Repository queries. Resolve the agent-only untracked policy in the capture layer.

  async statusPorcelain(cwd: string, untrackedFiles: UntrackedFiles = "all", maxPaths = Infinity, ignored?: (path: string) => void): Promise<StatusEntry[]> {
    if (untrackedFiles === "agent") throw new Error("Agent path selection must be resolved before invoking Git");
    const r = await this.checked(cwd, ["status", "--porcelain=v1", "--ignore-submodules=none", ...(ignored ? ["--ignored=matching"] : []), "-z", `--untracked-files=${untrackedFiles}`]);
    return parseStatusPorcelain(r.stdout, maxPaths, ignored);
  }

  /** Use the NUL-delimited index entries for snapshots and fingerprints, not the binary index file. */
  async indexRaw(cwd: string): Promise<Buffer> {
    const r = await this.checked(cwd, ["ls-files", "-s", "-z"]);
    return r.stdout;
  }

  async headInfo(cwd: string): Promise<HeadInfo> {
    const sha = await this.revVerify(cwd, "HEAD");
    if (!sha) {
      await this.checked(cwd, ["symbolic-ref", "--quiet", "HEAD"]); // legitimate unborn HEAD, not a broken detached one
      return { ref: "HEAD", sha: null };
    }
    const ref = decode((await this.checked(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout).trimEnd();
    if (!ref) throw new Error("Missing Git HEAD ref");
    return { ref, sha };
  }

  /** Return null only for a quiet rev-parse miss. Reject other errors and malformed object IDs. */
  async revVerify(cwd: string, rev: string): Promise<string | null> {
    const args = ["rev-parse", "-q", "--verify", rev];
    const r = await this.run(cwd, args);
    if (r.code === 1 && !r.stderr.length) return null;
    if (r.code !== 0) throw new GitError(args, r.code, r.stderr.toString("utf8"));
    const out = r.stdout.toString("utf8").trim();
    if (!OID.test(out)) throw new GitError(args, 0, "invalid object ID");
    return out;
  }

  async objectFormat(cwd: string): Promise<"sha1" | "sha256"> {
    const args = ["rev-parse", "--show-object-format"];
    const r = await this.checked(cwd, args);
    const format = r.stdout.toString("utf8").trim();
    if (format === "sha1" || format === "sha256") return format;
    throw new GitError(args, 0, `unknown object format: ${format}`);
  }

  async nullOid(cwd: string): Promise<string> {
    return "0".repeat((await this.objectFormat(cwd)) === "sha1" ? 40 : 64);
  }

  /** Read a required object; a missing object is an error, not an empty file. */
  async catFile(cwd: string, spec: string): Promise<Buffer> {
    const r = await this.checked(cwd, ["cat-file", "-p", spec]);
    return r.stdout;
  }

  async catFileExists(cwd: string, spec: string): Promise<boolean> {
    const args = ["cat-file", "-e", spec];
    const r = await this.run(cwd, args);
    if (r.code === 0) return true;
    if ((r.code === 1 && !r.stderr.length) || /Not a valid object name/i.test(r.stderr.toString())) return false;
    throw new GitError(args, r.code, r.stderr.toString());
  }

  async branchExists(cwd: string, ref: string): Promise<boolean> {
    return (await this.revVerify(cwd, `refs/heads/${ref}`)) !== null;
  }

  /** Map each full local branch ref to its tip object ID. */
  async localHeads(cwd: string): Promise<Map<string, string>> {
    const r = await this.checked(cwd, ["for-each-ref", "--format=%(refname)%00%(objectname)", "refs/heads"]);
    const heads = new Map<string, string>();
    for (const line of decode(r.stdout).split("\n")) {
      if (!line) continue;
      const nul = line.indexOf("\x00"), oid = line.slice(nul + 1);
      if (nul <= 0 || !line.startsWith("refs/heads/") || !OID.test(oid)) throw new GitError(["for-each-ref"], 0, "invalid branch record");
      heads.set(line.slice(0, nul), oid);
    }
    return heads;
  }

  async diffNameOnly(cwd: string, a: string, b: string, maxPaths = Infinity): Promise<string[]> {
    const r = await this.checked(cwd, ["diff", "--name-only", "-z", "--no-renames", a, b, "--"]);
    return pathList(r.stdout, maxPaths);
  }

  async diffRootNameOnly(cwd: string, sha: string): Promise<string[]> {
    const r = await this.checked(cwd, ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z", sha]);
    return [...nulFields(r.stdout)];
  }

  /** When one end has no commit, enumerate the other tree in full, not just its root commit. */
  async lsTreeNames(cwd: string, sha: string, maxPaths = Infinity): Promise<string[]> {
    const r = await this.checked(cwd, ["ls-tree", "-r", "--name-only", "-z", sha]);
    return pathList(r.stdout, maxPaths);
  }

  async remoteBranchesContaining(cwd: string, sha: string): Promise<string[]> {
    const r = await this.checked(cwd, ["branch", "-r", "--contains", sha, "--format=%(refname:short)"]);
    return r.stdout.toString("utf8").split("\n").map((s) => s.trim()).filter(Boolean);
  }

  async revListCount(cwd: string, range: string): Promise<number> {
    const r = await this.checked(cwd, ["rev-list", "--count", range]);
    return commitCount(r.stdout);
  }

  async mergeCommitsCount(cwd: string, range: string): Promise<number> {
    const r = await this.checked(cwd, ["rev-list", "--merges", "--count", range]);
    return commitCount(r.stdout);
  }

  /** List commits reachable from sha but not from any local remote-tracking ref. */
  async revListNotRemotes(cwd: string, sha: string): Promise<string[]> {
    const r = await this.checked(cwd, ["rev-list", sha, "--not", "--remotes"]);
    return r.stdout.toString("utf8").split("\n").map((s) => s.trim()).filter(Boolean);
  }

  /** Send the tip and excluded revisions over stdin to avoid the command-line length limit. */
  async revListExcluding(
    cwd: string,
    positiveSha: string,
    excludeShas: string[],
    options: { merges?: boolean; count?: boolean } = {},
  ): Promise<string[] | number> {
    const args = ["rev-list"];
    if (options.merges) args.push("--merges");
    if (options.count) args.push("--count");
    args.push("--stdin");
    const input = Buffer.from(`${positiveSha}\n${excludeShas.map((sha) => `^${sha}\n`).join("")}`, "utf8");
    const r = await this.checked(cwd, args, { input });
    if (options.count) return commitCount(r.stdout);
    const lines = r.stdout.length ? decode(r.stdout).trimEnd().split("\n") : [];
    if (lines.some((oid) => !OID.test(oid))) throw new GitError(args, 0, "invalid commit list");
    return lines;
  }

  async isAncestor(cwd: string, a: string, b: string): Promise<boolean> {
    const args = ["merge-base", "--is-ancestor", a, b];
    const r = await this.run(cwd, args);
    if (r.code === 0) return true;
    if (r.code === 1) return false;
    throw new GitError(args, r.code, r.stderr.toString("utf8"));
  }

  /** Look up the mode and type of a literal tree path, or return null if no entry matches. */
  async lsTreeMode(cwd: string, sha: string, rel: string): Promise<{ mode: string; type: string } | null> {
    const r = await this.checked(cwd, ["--literal-pathspecs", "ls-tree", "-z", sha, "--", rel]);
    const first = nulFields(r.stdout).next().value;
    if (!first) return null;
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
    if (r.code !== 0) {
      if (/not a git repository/i.test(r.stderr.toString("utf8"))) return null;
      throw new GitError(["rev-parse", "--show-toplevel"], r.code, r.stderr.toString("utf8"));
    }
    const out = decode(r.stdout).replace(/\n$/, "");
    if (!out) throw new Error("Missing Git topLevel");
    return out;
  }

  async isInsideWorkTree(cwd: string): Promise<boolean> {
    const args = ["rev-parse", "--is-inside-work-tree"];
    const r = await this.run(cwd, args);
    if (r.code === 0) {
      const value = r.stdout.toString().trim();
      if (value === "true" || value === "false") return value === "true";
    } else if (/not a git repository/i.test(r.stderr.toString())) return false;
    throw new GitError(args, r.code, r.stderr.toString() || "invalid worktree response");
  }

  /** Normalize diff --no-index exit code 1 (differences found) to success. */
  async diffNoIndex(cwd: string, args: string[], opts: GitRunOptions = {}): Promise<GitResult> {
    const r = await this.run(cwd, ["diff", "--no-index", "--no-color", "--no-ext-diff", ...args], {
      ...opts,
      env: { ...opts.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" },
    });
    return { code: r.code === 1 ? 0 : r.code, stdout: r.stdout, stderr: r.stderr };
  }
}

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A truncated NUL stream or a path that can't round-trip via a JS string isn't an empty/absent path. */
export function* nulFields(buf: Buffer): Generator<string> {
  for (let i = 0; i < buf.length;) {
    const end = buf.indexOf(0, i);
    if (end < 0) throw new Error("Truncated NUL-delimited Git output");
    yield decode(buf.subarray(i, end));
    i = end + 1;
  }
}

function pathList(buf: Buffer, limit: number): string[] {
  const paths: string[] = [];
  for (const rel of nulFields(buf)) {
    if (paths.length >= limit) throw new Error(`maxPathsPerTurn exceeded (${limit})`);
    if (!rel) throw new Error("Empty Git path");
    paths.push(rel);
  }
  return paths;
}

function commitCount(buf: Buffer): number {
  const value = buf.toString("ascii").trim();
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Invalid Git commit count");
  return Number(value);
}

const unmerged = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);
export function parseStatusPorcelain(buf: Buffer, maxPaths = Infinity, ignored?: (path: string) => void): StatusEntry[] {
  const tokens = nulFields(buf), out: StatusEntry[] = [];
  for (const tok of tokens) {
    if (tok.length < 4 || tok[2] !== " " || !/^[ MADRCUT?!]{2}$/.test(tok.slice(0, 2))) throw new Error("Malformed Git status record");
    if (ignored && tok.startsWith("!! ")) { ignored(tok.slice(3)); continue; }
    if (out.length >= maxPaths) throw new Error(`maxPathsPerTurn exceeded (${maxPaths})`);
    const x = tok[0], y = tok[1];
    const entry: StatusEntry = { x, y, path: tok.slice(3), untracked: x === "?" && y === "?", unmerged: unmerged.has(x + y) };
    if (/[RC]/.test(x + y)) {
      const source = tokens.next().value;
      if (!source) throw new Error("Missing Git rename source");
      entry.origPath = source;
    }
    out.push(entry);
  }
  return out;
}

export function* indexEntries(buf: Buffer): Generator<IndexEntry> {
  for (const tok of nulFields(buf)) {
    const tab = tok.indexOf("\t");
    if (tab < 0 || tab + 1 === tok.length) throw new Error("Malformed Git index entry");
    const [mode, sha, stage, extra] = tok.slice(0, tab).split(" ");
    if (!/^[0-7]{6}$/.test(mode) || !OID.test(sha) || !/^[0-3]$/.test(stage) || extra !== undefined) throw new Error("Malformed Git index metadata");
    yield { mode, sha, stage: Number(stage), path: tok.slice(tab + 1) };
  }
}

export function parseIndexEntries(buf: Buffer): IndexEntry[] { return [...indexEntries(buf)]; }
