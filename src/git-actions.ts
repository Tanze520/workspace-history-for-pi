/** The only repository-writing Git commands in the extension. Never force a checkout or replay an intent. */
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { inflate } from "node:zlib";
import type { GitRunner } from "./git.ts";
import { preflightSteps } from "./restore.ts";
import type { Store } from "./store.ts";
import { StoreFiles } from "./store-fs.ts";
import { ROOT_FILES_REL, type GitActionKind, type GitActionResult, type HeadInfo, type PlanStep, type Project, type ProjectTurn, type UntrackedFiles } from "./types.ts";
import { getLang, t } from "./i18n.ts";
import { nowIso, safeJoin, sha256 } from "./util.ts";

export interface ActionDeps { git: GitRunner; store: Store }
export interface GitActionPlan {
  kind: GitActionKind; applicable: boolean; ok: boolean; message: string; warning?: string; cmd?: string;
  /** Revalidate the whole confirmed set before its first write. run() repeats its own checks under the lease. */
  preflight: () => Promise<string | null>;
  /** Legacy caller hint can veto, but can never authorize an observed index fingerprint. */
  run: (expectedIndexFp?: string) => Promise<GitActionResult>;
}

type View = { head: HeadInfo; indexFp: string };
type Intent = { project: string; kind: GitActionKind; cmd: string; before: View; after: View };
type Compound = { store: Store; files: StoreFiles; turnId: string; txId: string; intents: Intent[]; receipts: Map<ProjectTurn, View>; finalChecks: Map<string, () => Promise<void>>; open: boolean; busy: boolean; unresolved: boolean };
const active = new AsyncLocalStorage<Compound>();
function owner(store: Store): Compound | undefined {
  const c = active.getStore();
  return c?.store === store && c.open ? c : undefined;
}
const msg = (zh: string, en: string) => getLang() === "en" ? en : zh;
const dirty = () => msg("工作区或暂存区不干净；拒绝自动 Git 回退，请先人工核验", "Worktree or index is dirty; automatic Git undo refused. Inspect it manually");
const unsupported = () => msg("Git 状态或快照无法安全验证，拒绝自动回退", "Cannot verify this Git state or snapshot; automatic undo refused");
const pending = (p: string) => msg(`Git 写入意图待人工核验；请检查 HEAD、分支、索引和文件，保留并核对 ${p}`, `Pending Git write intent: inspect HEAD, refs, index and files; preserve and reconcile ${p}`);
const intentPath = (store: Store) => path.join(store.stateDir, "git-intent.json");
// Fixed ceilings in addition to (never instead of) the runner's configured output limit.
const MAX_PATHS = 4096, INDEX_BYTES = 4 * 1024 * 1024, TOTAL_INDEX_BYTES = 16 * 1024 * 1024;
const PROOF_BYTES = 64 * 1024 * 1024, STATUS_BYTES = 64 * 1024;
const inflateBounded = promisify(inflate);
const limitError = () => msg("Git 自动回退超过安全上限", "Git undo exceeds its safety limit");
const oid = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const fp = /^[0-9a-f]{64}$/;
const check = (ok: unknown, message = unsupported()): void => { if (!ok) throw new Error(message); };
const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
const result = (kind: GitActionKind, status: GitActionResult["status"], message: string, cmd?: string): GitActionResult => ({ kind, status, message, cmd });
const noHooks = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: process.platform === "win32" ? "NUL" : "/dev/null", GIT_NO_LAZY_FETCH: "1" };

async function syncDir(dir: string): Promise<void> {
  if (process.platform === "win32") return;
  const h = await fs.open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await h.sync(); } finally { await h.close(); }
}
function marker(c: Compound): string {
  return JSON.stringify({ version: 1, txId: c.txId, sessionId: c.store.sessionId, turnId: c.turnId, intents: c.intents }, null, 2) + "\n";
}

/** Workspace-wide, not session-local. Even a truncated, unreadable or non-regular intent blocks new work. */
export async function assertNoPendingGitIntent(store: Store): Promise<void> {
  const p = intentPath(store);
  check(await fs.realpath(store.stateDir) === path.resolve(store.stateDir), t("conflict.unsafe"));
  const c = owner(store);
  const mine = c && c.intents.length > 0;
  let st;
  try { st = await fs.lstat(p); } catch (e) { if (missing(e) && !mine) return; throw e; }
  if (!mine || (c.unresolved && !c.busy) || !st.isFile() || !(await c.files.read(p, INDEX_BYTES)).equals(Buffer.from(marker(c)))) throw new Error(pending(p));
}

/** Keep the first Git write ambiguous across the ENTIRE compound until the caller attests file/index completion. */
export async function withGitCompound(store: Store, turnId: string, fn: () => Promise<boolean>): Promise<boolean> {
  return store.withWorkspaceWrite(async () => {
    await assertNoPendingGitIntent(store);
    if (await store.readJournal()) throw new Error(t("recover.pending"));
    if (owner(store)) return fn();
    const c: Compound = { store, files: new StoreFiles(store.stateDir, undefined, store.maxStateBytes), turnId, txId: randomUUID(), intents: [], receipts: new Map(), finalChecks: new Map(), open: true, busy: false, unresolved: false };
    return active.run(c, async () => {
      try {
        const ok = await fn();
        if (ok === true && (c.unresolved || c.busy)) throw new Error(pending(intentPath(store)));
        if (ok === true && c.intents.length) {
          if (await store.readJournal()) throw new Error(t("recover.pending"));
          for (const verify of c.finalChecks.values()) await verify(); // earlier projects can change during later file/Git stages
          await assertNoPendingGitIntent(store); // ownership AND persisted contents
          await c.files.unlink(intentPath(store));
        }
        return ok;
      } finally { c.open = false; }
    });
  });
}

async function persistIntent(c: Compound, intent: Intent): Promise<void> {
  await assertNoPendingGitIntent(c.store);
  if (await c.store.readJournal()) throw new Error(t("recover.pending"));
  const dest = intentPath(c.store), first = !c.intents.length;
  check(c.open && !c.unresolved && c.intents.length < MAX_PATHS);
  c.unresolved = true;
  c.intents.push(intent);
  const bytes = Buffer.from(marker(c));
  check(bytes.length <= INDEX_BYTES, limitError());
  if (first) await c.files.create(dest, bytes); // O_EXCL; a partial file is also a stop signal
  else await c.files.replace(dest, bytes);
}

function skipped(kind: GitActionKind, applicable: boolean, message: string): GitActionPlan {
  return { kind, applicable, ok: false, message, preflight: async () => message,
    run: async () => result(kind, applicable ? "refused" : "skipped", message) };
}
async function refusal(fn: () => Promise<void>): Promise<string | null> {
  try { await fn(); return null; } catch (e) { return (e as Error).message; }
}
const recorded = (pt: ProjectTurn): View => ({ head: pt.headAfter, indexFp: pt.indexAfterFp });
function coherent(pt: ProjectTurn): boolean {
  return pt.headMoved === (pt.headBefore.ref !== pt.headAfter.ref || pt.headBefore.sha !== pt.headAfter.sha) &&
    fp.test(pt.indexBeforeFp) && fp.test(pt.indexAfterFp) && pt.stagingChanged === (pt.indexBeforeFp !== pt.indexAfterFp) &&
    pt.commitsCreated === (pt.createdCommitShas?.length ?? 0) && !pt.stashChanged && pt.inProgressAfter.length === 0 && !pt.unavailablePaths.length;
}
function expected(deps: ActionDeps, pt: ProjectTurn): View {
  return owner(deps.store)?.receipts.get(pt) ?? recorded(pt);
}

/** File-only root entries must never reach Git. Refuse sequencers/locks and index states ls-files -s cannot represent. */
async function repoGuard(git: GitRunner, p: Project, pt: ProjectTurn, ownIndexLock = false): Promise<string> {
  check(p.rel !== ROOT_FILES_REL && p.rel === pt.project && await fs.realpath(p.root) === p.root && await git.topLevel(p.root) === p.root);
  check(pt.inProgressAfter.length === 0 && !pt.stashChanged && !pt.unavailablePaths.length);
  const gitDir = await fs.realpath((await git.checked(p.root, ["rev-parse", "--absolute-git-dir"])).stdout.toString().trimEnd());
  for (const name of ["MERGE_HEAD", "REBASE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-apply", "rebase-merge", "sequencer", "BISECT_START", "HEAD.lock", ...(ownIndexLock ? [] : ["index.lock"])]) {
    try { await fs.lstat(path.join(gitDir, name)); } catch (e) { if (missing(e)) continue; throw e; }
    throw new Error(`${unsupported()}: ${name}`);
  }
  check(!(await git.checked(p.root, ["rev-parse", "--shared-index-path"])).stdout.toString().trim());
  const entries = (await boundedOutput(git, p.root, ["ls-files", "--debug", "-z"])).toString();
  // Only ordinary entries, no assume-unchanged, skip-worktree, unmerged or intent-to-add bits.
  check(/^(?:[^\0]+\0  ctime: [\d:]+\n  mtime: [\d:]+\n  dev: \d+\tino: \d+\n  uid: \d+\tgid: \d+\n  size: \d+\tflags: 0\n)*$/.test(entries));
  return gitDir;
}

async function boundedOutput(git: GitRunner, cwd: string, args: string[], cap = INDEX_BYTES): Promise<Buffer> {
  const raw = (await git.checked(cwd, args, { maxBufferBytes: cap })).stdout;
  check(raw.length <= cap, limitError());
  return raw;
}
const indexRaw = (git: GitRunner, root: string) => boundedOutput(git, root, ["ls-files", "-s", "-z"]);

async function expectHead(git: GitRunner, p: Project, head: HeadInfo): Promise<void> {
  const now = await git.headInfo(p.root);
  const sym = await git.run(p.root, ["symbolic-ref", "-q", "HEAD"]);
  const refOk = head.ref === "HEAD" ? sym.code === 1 : sym.code === 0 && sym.stdout.toString().trimEnd() === `refs/heads/${head.ref}`;
  check(head.sha && oid.test(head.sha) && now.sha === head.sha && now.ref === head.ref && refOk,
    t("git.headMovedSince", { sha: now.sha?.slice(0, 12) ?? t("git.none") }));
}

async function expectView(git: GitRunner, p: Project, pt: ProjectTurn, view: View, ownIndexLock = false): Promise<string> {
  const dir = await repoGuard(git, p, pt, ownIndexLock);
  await expectHead(git, p, view.head);
  check(fp.test(view.indexFp) && sha256(await indexRaw(git, p.root)) === view.indexFp, t("git.indexChangedSince"));
  return dir;
}

async function requireClean(git: GitRunner, p: Project): Promise<void> {
  const status = await boundedOutput(git, p.root, ["-c", "core.filemode=true", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"], STATUS_BYTES);
  check(!status.length, dirty());
}

export interface RescueInfo { dir: string; files: number }
/** A path list and ls-files dump are not a backup. Never use them to justify overwriting dirty data. */
export async function rescueSnapshot(deps: ActionDeps, projects: Project[], _untrackedFiles: UntrackedFiles): Promise<RescueInfo | null> {
  let paths = 0, bytes = 0;
  check(projects.length <= MAX_PATHS, limitError());
  for (const p of projects) {
    if (p.rel === ROOT_FILES_REL) continue; // files-only, even if an older scope builder included it in this list
    check(await fs.realpath(p.root) === p.root && await deps.git.topLevel(p.root) === p.root);
    await requireClean(deps.git, p); // allowed backup payload: zero dirty paths, zero bytes (no disk allocation)
    const head = await deps.git.headInfo(p.root);
    const raw = await boundedOutput(deps.git, p.root, ["ls-files", "-s", "-z"], Math.min(INDEX_BYTES, TOTAL_INDEX_BYTES - bytes));
    bytes += raw.length;
    paths += entries(raw, p.root).size;
    check(paths <= MAX_PATHS && bytes <= TOTAL_INDEX_BYTES, limitError());
    await expectHead(deps.git, p, head); // a changed/ambiguous/unborn source is not a usable observation
  }
  return null;
}

type Spec = {
  kind: GitActionKind; cmd: string; message: string; warning?: string; success: string;
  before: () => View; after: () => View;
  validate: () => Promise<void>; write: () => Promise<void>; verify?: () => Promise<void>;
  finalVerify?: () => Promise<void>;
};
function action(deps: ActionDeps, p: Project, pt: ProjectTurn, s: Spec): GitActionPlan {
  const validate = async () => {
    await assertNoPendingGitIntent(deps.store);
    if (await deps.store.readJournal()) throw new Error(t("recover.pending"));
    await expectView(deps.git, p, pt, s.before());
    await s.validate();
  };
  return {
    kind: s.kind, applicable: true, ok: true, cmd: s.cmd, message: s.message, warning: s.warning,
    preflight: () => refusal(validate),
    run: async (hint) => {
      let out: GitActionResult;
      await withGitCompound(deps.store, "standalone", async () => {
        const c = owner(deps.store)!;
        check(!c.busy && !c.unresolved, pending(intentPath(deps.store)));
        c.busy = true;
        try {
          const before = structuredClone(s.before()), after = structuredClone(s.after());
          const err = hint !== undefined && hint !== before.indexFp ? t("git.indexChangedSince") : await refusal(validate);
          if (err) { out = result(s.kind, "refused", err, s.cmd); return false; }
          await persistIntent(c, { project: p.rel, kind: s.kind, cmd: s.cmd, before, after });
          try {
            await validate(); // intent I/O is not authorization for a new source state
            await expectView(deps.git, p, pt, before); // blob/attribute/object proofs above can also be slow
            await s.write();
            await expectView(deps.git, p, pt, after);
            await s.verify?.();
            out = result(s.kind, "done", s.success, s.cmd);
          } catch (e) { out = result(s.kind, "failed", (e as Error).message, s.cmd); }
          await deps.store.appendAction({ ...out, project: p.rel, at: nowIso() });
          if (out.status !== "done") return false;
          c.receipts.set(pt, after); // only a verified predecessor can supply the intermediate state
          c.finalChecks.set(p.root, async () => {
            await expectView(deps.git, p, pt, after);
            await s.finalVerify?.();
          });
          c.unresolved = false;
          return true;
        } finally { c.busy = false; }
      });
      return out!;
    },
  };
}

export function planUndoCommit(deps: ActionDeps, p: Project, pt: ProjectTurn): GitActionPlan {
  const kind = "reset-soft", commits = pt.createdCommitShas ?? [], target = pt.resetTarget, head = pt.headAfter.sha;
  if (!coherent(pt)) return skipped(kind, true, unsupported());
  // A rewind/cherry-pick onto a pre-existing same-branch tip is a real HEAD change, not a harmless no-op.
  if (!pt.commitsCreated) return skipped(kind, pt.headMoved && pt.headBefore.ref === pt.headAfter.ref, t("git.noCommitToEnd"));
  if (!target || !head || !oid.test(target) || !oid.test(head) || !commits.includes(head) ||
      pt.commitsCreated !== commits.length || !commits.every((v) => oid.test(v))) return skipped(kind, true, t("git.noCommitToEnd"));
  // A soft reset followed by checkout would make its own index dirty. Do not partially start this sequence.
  if (pt.headAfter.ref !== pt.headBefore.ref || target !== pt.headBefore.sha || pt.mergesInRange) return skipped(kind, true, unsupported());
  const cmd = `git reset --soft ${target.slice(0, 12)}`;
  return action(deps, p, pt, {
    kind, cmd, message: t("git.undoCommitDesc", { n: commits.length }), success: t("git.commitUndone", { n: commits.length }),
    warning: [pt.commitsPushed ? t("git.warnPushed") : "", pt.headAfter.ref === "HEAD" ? t("git.warnDetached") : ""].filter(Boolean).join(t("git.listSeparator")) || undefined,
    before: () => recorded(pt), after: () => ({ head: { ref: pt.headAfter.ref, sha: target }, indexFp: pt.indexAfterFp }),
    validate: async () => {
      check(!pt.d0Paths.length, dirty());
      await requireClean(deps.git, p);
      const range = `${target}..${head}`;
      check(await deps.git.isAncestor(p.root, target, head), t("git.notAncestor"));
      check(await deps.git.mergeCommitsCount(p.root, range) === 0, t("git.hasMerge"));
      const actual = (await deps.git.checked(p.root, ["rev-list", range])).stdout.toString().trim().split("\n").sort();
      check(actual.join("\n") === [...commits].sort().join("\n"));
    },
    write: async () => { await deps.git.checked(p.root, ["reset", "--soft", target], { env: noHooks }); },
  });
}

type Entry = { name: string; mode: string; id: string };
/** ls-tree / ls-files have different headers, but the same NUL-delimited literal path bytes. Never skip malformed rows. */
function entries(raw: Buffer, root: string, tree = false): Map<string, Entry> {
  check(raw.length <= INDEX_BYTES, limitError());
  let count = 0;
  for (const byte of raw) if (byte === 0 && ++count > MAX_PATHS) throw new Error(limitError());
  const text = raw.toString("utf8");
  check(Buffer.from(text).equals(raw));
  const rows = text.split("\0");
  check(rows.pop() === "");
  const map = new Map<string, Entry>();
  for (const row of rows) {
    const tab = row.indexOf("\t"), fields = row.slice(0, tab).split(" "), name = row.slice(tab + 1);
    const [mode, id] = tree ? [fields[0], fields[2]] : fields;
    check(tab > 0 && fields.length === 3 && (tree ? fields[1] === "blob" : fields[2] === "0") &&
      ["100644", "100755", "120000"].includes(mode) && oid.test(id) && !/^0+$/.test(id) &&
      !name.includes("\\") && safeJoin(root, name) && !map.has(name));
    map.set(name, { name, mode, id });
  }
  return map;
}
function treeFp(map: Map<string, Entry>): string {
  return sha256([...map.values()].map((e) => `${e.mode} ${e.id} 0\t${e.name}\0`).join(""));
}

async function checkoutProof(deps: ActionDeps, p: Project, pt: ProjectTurn, step: PlanStep | undefined, exactPaths: boolean): Promise<void> {
  const git = deps.git, ref = pt.headBefore.ref, base = pt.headBefore.sha!, head = pt.headAfter.sha!;
  if (ref !== "HEAD") {
    check(!!ref && !ref.startsWith("-") && (await git.checked(p.root, ["check-ref-format", "--branch", ref])).stdout.toString().trimEnd() === ref);
    check(await git.revVerify(p.root, `refs/heads/${ref}`) === base, t("git.branchMoved"));
    const resolved = await git.run(p.root, ["rev-parse", "--symbolic-full-name", "--verify", "--end-of-options", ref]);
    check(resolved.code === 0 && !resolved.stderr.length && resolved.stdout.toString().trimEnd() === `refs/heads/${ref}`, t("git.branchMoved"));
  }
  check(!pt.d0Paths.length && !pt.preTurnDirtyFiles?.length, dirty());
  await requireClean(git, p);
  const source = entries(await boundedOutput(git, p.root, ["ls-tree", "--full-tree", "-r", "-z", head]), p.root, true);
  const dest = entries(await boundedOutput(git, p.root, ["ls-tree", "--full-tree", "-r", "-z", base]), p.root, true);
  check(treeFp(source) === pt.indexAfterFp && treeFp(dest) === pt.indexBeforeFp, t("git.indexChangedSince"));
  const total = pt.files.reduce((sum, f) => sum + (f.before?.size ?? 0) + (f.after?.size ?? 0), 0);
  check(pt.files.length <= MAX_PATHS && Number.isSafeInteger(total) && total >= 0 && total <= PROOF_BYTES, limitError());
  const changes = new Map(pt.files.map((f) => [f.path, f]));
  const paths = new Set([...source.keys(), ...dest.keys()]);
  let covered = 0;
  for (const name of paths) {
    const a = source.get(name), b = dest.get(name);
    if (a?.id === b?.id && a?.mode === b?.mode) continue;
    covered++;
    const f = changes.get(name);
    check(f && path.posix.basename(name) !== ".gitattributes");
    for (const [e, content, type, mode] of [[a, f!.after, f!.afterType, f!.modeAfter], [b, f!.before, f!.beforeType, f!.modeBefore]] as const) {
      if (!e || !content) { check(!e && content === null); continue; }
      // Git blobs describe only the executable bit. Source permissions are compared in full by preflightSteps.
      // For materialized targets we also need the exact mode Git can create with this process's umask.
      check(e.mode === "120000" ? type === "symlink" : type === "file" && mode !== undefined &&
        !!(mode & 0o111) === (e.mode === "100755") && (e !== b || process.platform === "win32" || mode === ((e.mode === "100755" ? 0o777 : 0o666) & ~process.umask())));
      const data = await deps.store.getBlob(content);
      check(data.length === content.size && sha256(data) === content.sha256 &&
        createHash(e.id.length === 40 ? "sha1" : "sha256").update(`blob ${data.length}\0`).update(data).digest("hex") === e.id);
    }
  }
  // When checkout is the only file operation, it must account for every recorded change.
  if (exactPaths) check(covered === changes.size && changes.size === pt.files.length);
  // Worktree conversion/filters may not reproduce raw target blobs and may invoke external programs.
  // Decline those checkouts rather than bless the resulting bytes after the fact.
  if (changes.size) {
    const cfg = await git.run(p.root, ["config", "--get", "core.autocrlf"]);
    check(cfg.code === 1 || (cfg.code === 0 && ["false", "input"].includes(cfg.stdout.toString().trim())));
    const attrs = await git.checked(p.root, ["check-attr", "-z", "--stdin", "filter", "text", "eol", "ident", "working-tree-encoding", "crlf"],
      { input: Buffer.from([...changes.keys()].join("\0") + "\0"), maxBufferBytes: INDEX_BYTES });
    const fields = attrs.stdout.toString().split("\0");
    check(fields.pop() === "" && fields.length === 18 * changes.size && fields.every((v, i) => i % 3 !== 2 || v === "unspecified" || v === "unset"));
  }
  // Verify the *actual* paths Git can touch against the snapshot, even if Git status elides mode bits.
  // Use the record, not a possibly incomplete caller-supplied list.
  const local = { ...p, rel: "." };
  await preflightSteps([{ turnId: step?.turnId ?? "checkout", seq: step?.seq ?? 0, kind: "undo", project: local, files: pt.files }],
    { kind: "git", workspaceRoot: local.root, projects: [local], skipped: [] }, deps.store);
}

export async function planCheckoutBefore(deps: ActionDeps, p: Project, pt: ProjectTurn, step: PlanStep | undefined, _uf: UntrackedFiles, preserveSourceTip = false): Promise<GitActionPlan> {
  const kind = "checkout", { ref, sha: base } = pt.headBefore, { ref: sourceRef, sha: head } = pt.headAfter;
  const commits = pt.createdCommitShas ?? [];
  if (!coherent(pt)) return skipped(kind, true, unsupported());
  if (!pt.headMoved || ref === sourceRef) return skipped(kind, false, t("git.headNotMoved"));
  if (!base || !oid.test(base) || !head || !oid.test(head)) return skipped(kind, true, t("git.unborn"));
  if (preserveSourceTip) {
    if (ref === "HEAD" || sourceRef === "HEAD" || pt.resetTarget !== base || pt.mergesInRange || !commits.includes(head)) {
      return skipped(kind, true, unsupported());
    }
  } else if (commits.length) return skipped(kind, true, unsupported());

  const verifySource = async () => {
    check(await deps.git.revVerify(p.root, `refs/heads/${sourceRef}`) === head,
      msg(`保留分支 ${sourceRef} 已移动，无法确认其仍指向 ${head.slice(0, 12)}`,
        `Cannot confirm that the branch to keep (${sourceRef}) still points at ${head.slice(0, 12)}`));
  };
  const target = ref === "HEAD" ? ["--detach", base] : [ref];
  const args = ["checkout", "--no-overwrite-ignore", "--no-guess", "--no-recurse-submodules", ...target, "--"];
  const plan = action(deps, p, pt, {
    kind, cmd: `git ${args.join(" ")}`,
    message: preserveSourceTip
      ? msg(`切回 ${ref}（${base.slice(0, 12)}）；保留 ${sourceRef} 及其提交 ${head.slice(0, 12)}。此操作不会进入 /redo。`,
        `Return to ${ref} (${base.slice(0, 12)}); keep ${sourceRef} and its commit ${head.slice(0, 12)}. This action is not added to /redo.`)
      : t("git.checkoutDesc", { ref }),
    success: preserveSourceTip
      ? msg(`已切回 ${ref}，并保留 ${sourceRef}（${head.slice(0, 12)}）`, `Returned to ${ref}; kept ${sourceRef} (${head.slice(0, 12)})`)
      : ref === "HEAD" ? t("git.switchedDetached", { sha: base.slice(0, 12) }) : t("git.switchedTo", { ref }),
    before: () => recorded(pt), after: () => ({ head: pt.headBefore, indexFp: pt.indexBeforeFp }),
    validate: async () => {
      if (preserveSourceTip) {
        await verifySource();
        check(await deps.git.isAncestor(p.root, base, head));
        const actual = (await boundedOutput(deps.git, p.root, ["rev-list", `${base}..${head}`])).toString().trim().split("\n");
        check(actual.sort().join("\n") === [...commits].sort().join("\n"));
        check(await deps.git.mergeCommitsCount(p.root, `${base}..${head}`) === 0);
      }
      await checkoutProof(deps, p, pt, step, preserveSourceTip);
    },
    finalVerify: preserveSourceTip ? verifySource : undefined,
    write: async () => {
      if (preserveSourceTip) await verifySource();
      if (ref !== "HEAD") check(await deps.git.revVerify(p.root, `refs/heads/${ref}`) === base, t("git.branchMoved"));
      await deps.git.checked(p.root, args, { env: noHooks });
    },
    verify: async () => {
      if (preserveSourceTip) await verifySource();
      await requireClean(deps.git, p);
      const local = { ...p, rel: "." };
      await preflightSteps([{ turnId: "verify checkout", seq: 0, project: local, kind: "redo", files: pt.files }],
        { kind: "git", workspaceRoot: local.root, projects: [local], skipped: [] }, deps.store);
    },
  });
  const err = await plan.preflight();
  return err ? skipped(kind, true, err) : plan;
}

async function indexSnapshot(deps: ActionDeps, p: Project, pt: ProjectTurn): Promise<Map<string, Entry>> {
  const ref = pt.indexBefore!;
  check(ref.size <= INDEX_BYTES && ref.size >= 0, limitError());
  const compressed = await deps.store.getBlob(ref);
  check(compressed.length === ref.size && sha256(compressed) === ref.sha256, t("git.indexMismatch"));
  const raw = await inflateBounded(compressed, { maxOutputLength: INDEX_BYTES });
  check(sha256(raw) === pt.indexBeforeFp, t("git.indexMismatch"));
  const map = entries(raw, p.root);
  const ids = [...new Set([...map.values()].map((e) => e.id))];
  if (ids.length) {
    const types = await deps.git.checked(p.root, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], { input: Buffer.from(ids.join("\n") + "\n"), env: noHooks });
    check(types.stdout.toString() === ids.map((id) => `${id} blob\n`).join(""));
  }
  return map;
}

/** Reserve Git's own index.lock before checking the real index. Build and verify the candidate as a private
 * alternate index; failed update-index or a bad fingerprint never replaces the user's binary index. */
async function replaceIndex(deps: ActionDeps, p: Project, pt: ProjectTurn, view: View): Promise<void> {
  if (view.indexFp === pt.indexBeforeFp) return;
  const git = deps.git;
  const dir = await expectView(git, p, pt, view);
  const index = (await git.checked(p.root, ["rev-parse", "--path-format=absolute", "--git-path", "index"])).stdout.toString().trimEnd();
  check(await fs.realpath(index) === path.join(dir, "index"));
  const lock = path.join(dir, "index.lock");
  const st = await fs.lstat(index);
  check(st.isFile() && st.size <= INDEX_BYTES, limitError());
  const h = await fs.open(lock, "wx", 0o600);
  let installed = false;
  try {
    try {
      const original = await fs.open(index, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const buf = Buffer.alloc(st.size + 1);
        let n = 0;
        while (n < buf.length) { const r = await original.read(buf, n, buf.length - n, n); if (!r.bytesRead) break; n += r.bytesRead; }
        check(n === st.size, t("git.indexChangedSince"));
        await h.writeFile(buf.subarray(0, n));
      } finally { await original.close(); }
    } finally { await h.close(); }
    await expectView(git, p, pt, view, true);
    const source = entries(await indexRaw(git, p.root), p.root), dest = await indexSnapshot(deps, p, pt);
    const zeros = await git.nullOid(p.root);
    const delta: string[] = [];
    for (const e of source.values()) if (!dest.has(e.name)) delta.push(`0 ${zeros}\t${e.name}\0`);
    for (const e of dest.values()) {
      const prev = source.get(e.name);
      if (prev?.id !== e.id || prev.mode !== e.mode) delta.push(`${e.mode} ${e.id} 0\t${e.name}\0`);
    }
    const env = { ...noHooks, GIT_INDEX_FILE: lock };
    await git.checked(p.root, ["update-index", "-z", "--index-info"], { input: Buffer.from(delta.join("")), env });
    check(sha256((await git.checked(p.root, ["ls-files", "-s", "-z"], { env, maxBufferBytes: INDEX_BYTES })).stdout) === pt.indexBeforeFp, t("git.indexMismatch"));
    const candidate = await fs.open(lock, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
    try { check((await candidate.stat()).size <= INDEX_BYTES, limitError()); await candidate.chmod(st.mode & 0o777); await candidate.sync(); }
    finally { await candidate.close(); }
    await expectView(git, p, pt, view, true);
    await fs.rename(lock, index);
    installed = true;
    await syncDir(dir);
  } finally { if (!installed) await fs.unlink(lock); }
}

export async function planRestoreIndex(deps: ActionDeps, p: Project, pt: ProjectTurn): Promise<GitActionPlan> {
  const kind = "restore-index";
  if (!coherent(pt)) return skipped(kind, true, unsupported());
  if (!pt.stagingChanged) return skipped(kind, false, t("git.stagingUnchanged"));
  // File replay would manufacture a dirty intermediate with no verified Git predecessor for this index-only plan.
  if (!pt.indexBefore || (!pt.headMoved && pt.files.length)) return skipped(kind, true, unsupported());
  const plan = action(deps, p, pt, {
    kind, cmd: "git update-index -z --index-info", message: t("git.restoreIndexDesc"), success: t("git.indexRestored"),
    before: () => expected(deps, pt), after: () => ({ head: expected(deps, pt).head, indexFp: pt.indexBeforeFp }),
    validate: async () => {
      // A known prior reset/checkout can itself produce a staged diff. An unproven dirty starting repo cannot.
      if (!owner(deps.store)?.receipts.has(pt)) await requireClean(deps.git, p);
      entries(await indexRaw(deps.git, p.root), p.root);
      await indexSnapshot(deps, p, pt);
    },
    write: () => replaceIndex(deps, p, pt, expected(deps, pt)),
  });
  const err = await plan.preflight();
  return err ? skipped(kind, true, err) : plan;
}
