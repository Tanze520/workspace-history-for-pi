import { createHash } from "node:crypto";
import { GitError, GitRunner, nulFields } from "./git.ts";
import { exactText } from "./capture-io.ts";
import type { CaptureBudget } from "./capture-budget.ts";
import type { IndexEntry, Ref } from "./types.ts";
import type { Store } from "./store.ts";
import { isBinary } from "./util.ts";

export function regularMode(mode: string): number | undefined {
  return mode === "100755" ? 0o755 : mode === "100644" ? 0o644 : undefined;
}

function* pathBatches(names: string[]): Generator<string[]> {
  for (let i = 0; i < names.length;) {
    const start = i;
    for (let bytes = 0; i < names.length && bytes < 16 * 1024; i++) bytes += Buffer.byteLength(names[i]) + 1;
    yield names.slice(start, i);
  }
}

/** A narrowed scope doesn't inspect this parent's full status/index. Check just the boundary,
 * including staged removals (which no longer appear in ls-files) and clean gitlinks. */
export async function checkIndependent(git: GitRunner, parent: string, children: string[]): Promise<void> {
  for (const batch of pathBatches(children)) {
    for (const args of [["ls-files", "--cached"], ["diff", "--cached", "--ignore-submodules=none", "--no-renames", "--name-only"]]) {
      const r = await git.checked(parent, ["--literal-pathspecs", ...args, "-z", "--", ...batch]);
      if (r.stdout.length) throw new Error(`Tracked path or submodule overlaps nested project: ${nulFields(r.stdout).next().value}`);
    }
  }
}

/** Never read an ignored/excluded payload just because a file tool named the path. */
export async function trackedTarget(git: GitRunner, root: string, rel: string): Promise<boolean> {
  return (await trackedPaths(git, root, [rel])).has(rel);
}

export async function trackedPaths(git: GitRunner, root: string, names: string[]): Promise<Set<string>> {
  return listedPaths(git, root, names, ["--cached"]);
}

/** Ask Git for exact, non-ignored untracked targets only. Never expand an arbitrary tool path as a glob. */
export async function untrackedTargets(git: GitRunner, root: string, names: string[]): Promise<Set<string>> {
  return listedPaths(git, root, names, ["--others", "--exclude-standard"]);
}

async function listedPaths(git: GitRunner, root: string, names: string[], flags: string[]): Promise<Set<string>> {
  const result = new Set<string>();
  for (const batch of pathBatches(names)) {
    const exact = new Set(batch);
    const r = await git.checked(root, ["--literal-pathspecs", "ls-files", ...flags, "-z", "--", ...batch]);
    for (const name of nulFields(r.stdout)) {
      if (!exact.has(name)) throw new Error(`Unexpected Git path: ${name}`);
      result.add(name);
    }
  }
  return result;
}

export async function checkVisibility(git: GitRunner, root: string, needConversion = true): Promise<boolean> {
  // ls-files -s does not encode assume-unchanged, skip-worktree or intent-to-add; never promise to restore such an index.
  const debug = (await git.checked(root, ["ls-files", "--debug", "-z"])).stdout;
  for (let i = 0; i < debug.length;) {
    const nul = debug.indexOf(0, i), flags = debug.indexOf("\tflags: ", nul + 1), end = debug.indexOf(10, flags + 1);
    if (nul <= i || flags <= nul || end <= flags || debug.toString("ascii", flags + 8, end) !== "0") throw new Error("Unsupported Git index flags (skip-worktree/assume-unchanged/intent-to-add) or malformed ls-files --debug");
    i = end + 1;
  }
  if (!needConversion) return false;
  // With auto-CRLF even a path with no attributes may not equal its canonical blob.
  const args = ["config", "--get", "core.autocrlf"];
  const r = await git.run(root, args);
  if (r.code === 1 && !r.stderr.length) return false;
  if (r.code !== 0) throw new GitError(args, r.code, r.stderr.toString());
  return !/^(false|no|off|0)$/i.test(r.stdout.toString().trim());
}

const conversions = new Set(["filter", "text", "eol", "crlf", "ident", "working-tree-encoding"]);
/** check-attr --all is sparse (and respects info/global attributes); batch, never spawn per path. */
export async function convertedPaths(git: GitRunner, root: string, entries: IndexEntry[]): Promise<Set<string>> {
  const result = new Set<string>();
  if (!entries.length) return result;
  const input = Buffer.from(entries.map((e) => `${e.path}\0`).join(""));
  const r = await git.checked(root, ["check-attr", "--stdin", "-z", "--all"], { input });
  const fields = nulFields(r.stdout);
  for (const name of fields) {
    const attr = fields.next(), value = fields.next();
    if (!name || attr.done || value.done) throw new Error("Malformed git check-attr output");
    if (conversions.has(attr.value) && value.value !== "unset" && value.value !== "unspecified") result.add(name);
  }
  return result;
}

/** Ignored payloads aren't captured. Their *old* names/opaque directories rule out a false "absent",
 * even if .gitignore, info/exclude, or global ignore settings changed during the agent run. */
export function verifyAbsent(ignored: Set<string>, added: string[], check: () => void): void {
  if (!added.length || !ignored.size) return;
  const overlaps = (name: string, candidates: Set<string>) => {
    check();
    for (let end = name.length; end > 0; end = name.lastIndexOf("/", end - 1)) {
      if (candidates.has(name.slice(0, end))) throw new Error(`Cannot prove path was absent; overlaps pre-turn ignored content: ${name}`);
    }
  };
  for (const rel of added) overlaps(rel, ignored);
  const targets = new Set(added);
  for (const rel of ignored) overlaps(rel, targets);
}

export interface BlobInfo { content: Ref; binary: boolean }

/** Reserve all old content (also multiple paths with the same oid) *before* requesting payloads. */
export async function fallbackBlobs(
  git: GitRunner, root: string, entries: IndexEntry[], budget: CaptureBudget, store: Store, outputLimit: number,
): Promise<Map<string, BlobInfo>> {
  const blobs = new Map<string, BlobInfo>();
  const ids = [...new Set(entries.map((e) => e.sha))];
  const links = new Set(entries.filter((e) => e.mode === "120000").map((e) => e.sha));
  const sizes = new Map<string, number>();
  const stdin = (batch: string[]) => Buffer.from(batch.join("\n") + "\n");
  for (let i = 0; i < ids.length; i += 256) {
    const batch = ids.slice(i, i + 256);
    const r = await git.checked(root, ["cat-file", "--batch-check"], { input: stdin(batch) });
    const lines = r.stdout.toString("ascii").trimEnd().split("\n");
    if (lines.length !== batch.length) throw new Error("Incomplete git cat-file --batch-check");
    for (const [j, line] of lines.entries()) {
      const [id, type, size] = line.split(" ");
      if (id !== batch[j] || type !== "blob" || !/^\d+$/.test(size)) throw new Error(`Missing/unsupported Git blob: ${line}`);
      sizes.set(id, Number(size));
    }
  }
  for (const e of entries) {
    const size = sizes.get(e.sha)!;
    budget.reserve(size, `Git fallback: ${e.path}`);
    if (size > outputLimit) throw new Error(`Git fallback exceeds maxGitOutputBytes (${outputLimit}): ${e.path}`);
  }
  const save = async (id: string, data: Buffer) => {
    budget.check();
    if (data.length !== sizes.get(id)) throw new Error(`Git blob size changed: ${id}`);
    const oid = createHash(id.length === 64 ? "sha256" : "sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
    if (oid !== id) throw new Error(`Git blob content does not match old object ID (replacement/corruption): ${id}`);
    if (links.has(id) && (!exactText(data).length || data.includes(0))) throw new Error(`Unrepresentable old symlink target: ${id}`);
    blobs.set(id, { content: await store.putBlob(data), binary: isBinary(data) });
  };
  const header = (id: string) => `${id} blob ${sizes.get(id)}\n`;
  let group: string[] = [], bytes = 0;
  const flush = async () => {
    if (!group.length) return;
    const r = await git.checked(root, ["cat-file", "--batch"], { input: stdin(group), maxBufferBytes: bytes });
    let at = 0;
    for (const id of group) {
      const h = header(id), size = sizes.get(id)!;
      if (r.stdout.toString("ascii", at, at + h.length) !== h || r.stdout[at + h.length + size] !== 10) throw new Error("Malformed git cat-file --batch frame");
      at += h.length;
      await save(id, r.stdout.subarray(at, at + size));
      at += size + 1;
    }
    if (at !== r.stdout.length) throw new Error("Unexpected git cat-file --batch trailer");
    group = []; bytes = 0;
  };
  const groupLimit = Math.min(outputLimit, 1024 * 1024);
  for (const id of ids) {
    const size = sizes.get(id)!, frame = header(id).length + size + 1;
    if (bytes + frame > groupLimit) await flush();
    if (frame > groupLimit) {
      const r = await git.checked(root, ["cat-file", "blob", id], { maxBufferBytes: size });
      await save(id, r.stdout);
    } else { group.push(id); bytes += frame; }
  }
  await flush();
  return blobs;
}
