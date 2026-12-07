/** Git 写操作只集中在本模块；所有计划都必须在实际执行时重新验证安全条件。 */
import { promises as fs } from "node:fs";
import path from "node:path";
import type { GitRunner } from "./git.ts";
import { parseIndexEntries } from "./git.ts";
import type { Store } from "./store.ts";
import type { GitActionKind, GitActionResult, PlanStep, Project, ProjectTurn } from "./types.ts";
import { t } from "./i18n.ts";
import { Mutex, nowIso, readContent, safeJoin, sha256 } from "./util.ts";

export interface ActionDeps {
  git: GitRunner;
  store: Store;
}

export interface GitActionPlan {
  kind: GitActionKind;
  applicable: boolean;
  ok: boolean;
  message: string;
  warning?: string;
  cmd?: string;
  /** restore-index 可传入前序 Git 动作完成后、文件恢复前的中间指纹 */
  run: (expectedIndexFp?: string) => Promise<GitActionResult>;
}

const WRITE_MUTEX = new Mutex();

function result(kind: GitActionKind, status: GitActionResult["status"], message: string, cmd?: string): GitActionResult {
  return { kind, status, message, cmd };
}

const SKIP = (): string => t("git.skip");

async function journal(store: Store, project: string, r: GitActionResult): Promise<void> {
  await store.appendAction({ ...r, project, at: nowIso() });
}

export interface RescueInfo {
  dir: string;
  files: number;
}

/** 救援副本：当前所有脏文件 + 当前索引列表；任何读取/写入失败都中止 Git 回退。 */
export async function rescueSnapshot(deps: ActionDeps, projects: Project[], untrackedFiles: "all" | "normal"): Promise<RescueInfo | null> {
  let total = 0;
  let dir = "";
  for (const project of projects) {
    const entries = await deps.git.statusPorcelain(project.root, untrackedFiles);
    if (entries.length === 0) continue;
    if (!dir) dir = await deps.store.makeRescueDir();
    const base = path.join(dir, project.rel === "." ? "_root" : project.rel);
    const manifest: Array<{ path: string; type: "file" | "symlink"; mode?: number }> = [];
    for (const e of entries) {
      for (const p of [e.path, ...(e.origPath ? [e.origPath] : [])]) {
        const abs = safeJoin(project.root, p);
        const target = safeJoin(base, p);
        if (!abs || !target) throw new Error(`${t("conflict.unsafe")}: ${project.rel}/${p}`);
        const c = await readContent(abs);
        if (c.kind === "absent") continue;
        await fs.mkdir(path.dirname(target), { recursive: true });
        if (c.kind === "symlink") {
          await fs.writeFile(target, c.target, "utf8");
          manifest.push({ path: p, type: "symlink" });
        } else {
          await fs.writeFile(target, c.data, { mode: 0o644 });
          manifest.push({ path: p, type: "file", mode: c.mode });
        }
        total++;
      }
    }
    const raw = await deps.git.indexRaw(project.root);
    await fs.mkdir(base, { recursive: true });
    await fs.writeFile(path.join(base, ".index.ls-files.txt"), raw.toString("utf8"), "utf8");
    await fs.writeFile(path.join(base, ".rescue-manifest.json"), JSON.stringify({ project: project.rel, at: nowIso(), files: manifest }, null, 2), "utf8");
  }
  return dir ? { dir, files: total } : null;
}

/** 撤销已证实由本轮创建的提交；已有分支使用自己的轮前 tip，而不是机械使用 headBefore。 */
export function planUndoCommit(deps: ActionDeps, project: Project, pt: ProjectTurn): GitActionPlan {
  const kind = "reset-soft" as const;
  const commits = pt.createdCommitShas ?? [];
  const resetTarget = pt.resetTarget ?? null;
  const base = { kind, applicable: commits.length > 0 } as const;
  if (!resetTarget || !pt.headAfter.sha) {
    return { ...base, ok: false, message: t("git.noCommitToEnd"), run: async () => result(kind, "skipped", SKIP()) };
  }
  const cmd = `git reset --soft ${resetTarget.slice(0, 12)}`;
  return {
    ...base,
    ok: true,
    cmd,
    warning: [pt.commitsPushed ? t("git.warnPushed") : "", pt.headAfter.ref === "HEAD" ? t("git.warnDetached") : ""].filter(Boolean).join(t("git.listSeparator")) || undefined,
    message: t("git.undoCommitDesc", { n: commits.length }),
    run: async () => {
      const headNow = await deps.git.headInfo(project.root);
      if (headNow.sha !== pt.headAfter.sha || headNow.ref !== pt.headAfter.ref) {
        return result(kind, "refused", t("git.headMovedSince", { sha: headNow.sha?.slice(0, 12) ?? t("git.none") }));
      }
      if (!(await deps.git.isAncestor(project.root, resetTarget, pt.headAfter.sha!))) return result(kind, "refused", t("git.notAncestor"));
      if (pt.mergesInRange > 0) return result(kind, "refused", t("git.hasMerge"));
      return WRITE_MUTEX.run(async () => {
        const r = await deps.git.run(project.root, ["reset", "--soft", resetTarget]);
        const out = r.code === 0 ? result(kind, "done", t("git.commitUndone", { n: commits.length }), cmd) : result(kind, "failed", t("git.resetSoftFailed", { msg: r.stderr.toString("utf8").trim() }), cmd);
        await journal(deps.store, project.rel, out);
        return out;
      });
    },
  };
}

/** 切回原分支；分支 tip 和脏文件集在 plan 与 run 阶段都检查。 */
export async function planCheckoutBefore(deps: ActionDeps, project: Project, pt: ProjectTurn, step: PlanStep | undefined, untrackedFiles: "all" | "normal"): Promise<GitActionPlan> {
  const kind = "checkout" as const;
  const refSwitched = pt.headBefore.ref !== pt.headAfter.ref;
  const skip = { kind, applicable: pt.headMoved && refSwitched, ok: false, message: "", run: async () => result(kind, "skipped", SKIP()) };
  // 同一分支上的提交/reset 由 reset-soft 处理，不需要也不能强制 checkout 已移动的分支。
  if (!pt.headMoved || !refSwitched) return { ...skip, message: t("git.headNotMoved") };
  if (!pt.headBefore.sha) return { ...skip, message: t("git.unborn") };
  if (!(await deps.git.catFileExists(project.root, pt.headBefore.sha))) return { ...skip, message: t("git.commitGone") };

  const ref = pt.headBefore.ref;
  const branchExists = ref !== "HEAD" && (await deps.git.branchExists(project.root, ref));
  const target = branchExists ? ref : pt.headBefore.sha;
  const cmd = `git checkout -f ${target === pt.headBefore.sha ? target.slice(0, 12) : target}`;
  const warning = branchExists ? undefined : t("git.warnBranchGone");
  const allowed = new Set<string>(pt.d0Paths);
  for (const f of step?.files ?? []) allowed.add(f.path);

  const preflight = async (): Promise<string | null> => {
    if (branchExists && (await deps.git.revVerify(project.root, `refs/heads/${ref}`)) !== pt.headBefore.sha) return t("git.branchMoved");
    const now = await deps.git.statusPorcelain(project.root, untrackedFiles);
    const others = now.flatMap((e) => [e.path, ...(e.origPath ? [e.origPath] : [])]).filter((p) => !allowed.has(p));
    return others.length ? t("git.outsideChanges", { n: others.length, list: others.slice(0, 3).join(t("git.listSeparator")) }) : null;
  };

  const initialError = await preflight();
  if (initialError) return { ...skip, message: initialError };
  return {
    kind,
    applicable: true,
    ok: true,
    cmd,
    warning,
    message: t("git.checkoutDesc", { ref: ref === "HEAD" ? "detached" : ref }),
    run: () => WRITE_MUTEX.run(async () => {
      const currentError = await preflight();
      if (currentError) return result(kind, "refused", currentError, cmd);
      const r = await deps.git.run(project.root, ["checkout", "-f", target]);
      if (r.code !== 0) {
        const out = result(kind, "failed", t("git.checkoutFailed", { msg: r.stderr.toString("utf8").trim() }), cmd);
        await journal(deps.store, project.rel, out);
        return out;
      }
      const headNow = await deps.git.headInfo(project.root);
      const refOk = branchExists ? headNow.ref === ref : headNow.ref === "HEAD";
      const out = headNow.sha === pt.headBefore.sha && refOk
        ? result(kind, "done", branchExists ? t("git.switchedTo", { ref }) : t("git.switchedDetached", { sha: pt.headBefore.sha!.slice(0, 12) }), cmd)
        : result(kind, "failed", t("git.headMismatch", { sha: headNow.sha?.slice(0, 12) ?? t("git.none") }), cmd);
      await journal(deps.store, project.rel, out);
      return out;
    }),
  };
}

/** 用快照重建索引；执行时重验当前指纹，并按仓库 object format 生成 null OID。 */
export async function planRestoreIndex(deps: ActionDeps, project: Project, pt: ProjectTurn): Promise<GitActionPlan> {
  const kind = "restore-index" as const;
  const skip = { kind, applicable: pt.stagingChanged && pt.indexBefore !== null, ok: false, message: "", run: async () => result(kind, "skipped", SKIP()) };
  if (!pt.stagingChanged || !pt.indexBefore) return { ...skip, message: t("git.stagingUnchanged") };
  const nowRaw = await deps.git.indexRaw(project.root);
  if (sha256(nowRaw) !== pt.indexAfterFp) return { ...skip, message: t("git.indexChangedSince") };
  const snapshotRaw = await deps.store.getCompressed(pt.indexBefore);
  const snapshotPaths = new Set(parseIndexEntries(snapshotRaw).map((e) => e.path));
  const currentPaths = [...new Set(parseIndexEntries(nowRaw).map((e) => e.path))];
  const nullOid = await deps.git.nullOid(project.root);
  const removalCount = currentPaths.filter((p) => !snapshotPaths.has(p)).length;
  const cmd = t("git.restoreIndexCmd", { n: parseIndexEntries(snapshotRaw).length, removals: removalCount ? t("git.removals", { n: removalCount }) : "" });
  return {
    kind,
    applicable: true,
    ok: true,
    cmd,
    message: t("git.restoreIndexDesc"),
    run: (expectedIndexFp = pt.indexAfterFp) => WRITE_MUTEX.run(async () => {
      const current = await deps.git.indexRaw(project.root);
      if (sha256(current) !== expectedIndexFp) return result(kind, "refused", t("git.indexChangedSince"), cmd);
      // reset/checkout 可能已经改变路径集；必须按执行时的实际 index 与快照并集生成清除列表。
      const clearPaths = new Set<string>([...parseIndexEntries(current).map((e) => e.path), ...snapshotPaths]);
      const clearing = Buffer.from([...clearPaths].map((p) => `0 ${nullOid}\t${p}\x00`).join(""), "utf8");
      const input = Buffer.concat([clearing, snapshotRaw]);
      const r = await deps.git.run(project.root, ["update-index", "-z", "--index-info"], { input });
      if (r.code !== 0) {
        const out = result(kind, "failed", t("git.updateIndexFailed", { msg: r.stderr.toString("utf8").trim() }), cmd);
        await journal(deps.store, project.rel, out);
        return out;
      }
      const fp = sha256(await deps.git.indexRaw(project.root));
      const out = fp === pt.indexBeforeFp ? result(kind, "done", t("git.indexRestored"), cmd) : result(kind, "failed", t("git.indexMismatch"), cmd);
      await journal(deps.store, project.rel, out);
      return out;
    }),
  };
}
