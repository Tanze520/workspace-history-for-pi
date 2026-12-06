/**
 * 三项 opt-in git 回退动作 —— 整个扩展里唯一会写仓库的模块。
 * 只在 /undo 的 [4] 路径下、由用户逐项确认后调用；每项先救援副本、再预检、再执行、再核验。
 * 写命令清单：git reset --soft / git checkout -f / git update-index -z --index-info
 */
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
  /** 是否适用于本轮（不适用则 controller 不询问） */
  applicable: boolean;
  /** 预检是否通过 */
  ok: boolean;
  message: string;
  warning?: string;
  cmd?: string;
  run: () => Promise<GitActionResult>;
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

/** 救援副本：当前所有脏文件 + 当前索引列表，写到 rescue/<时间>/ 下 */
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
        if (!abs) continue;
        const c = await readContent(abs);
        if (c.kind === "absent") continue;
        const target = path.join(base, p);
        await fs.mkdir(path.dirname(target), { recursive: true });
        if (c.kind === "symlink") {
          await fs.writeFile(target, c.target, "utf8");
          manifest.push({ path: p, type: "symlink", mode: c.mode });
        } else {
          await fs.writeFile(target, c.data, { mode: 0o644 });
          manifest.push({ path: p, type: "file", mode: c.mode });
        }
        total++;
      }
    }
    const raw = await deps.git.indexRaw(project.root);
    await fs.writeFile(path.join(base, ".index.ls-files.txt"), raw.toString("utf8"), "utf8");
    await fs.writeFile(path.join(base, ".rescue-manifest.json"), JSON.stringify({ project: project.rel, at: nowIso(), files: manifest }, null, 2), "utf8");
  }
  return dir ? { dir, files: total } : null;
}

/** 撤销提交：git reset --soft <headBefore> */
export function planUndoCommit(deps: ActionDeps, project: Project, pt: ProjectTurn): GitActionPlan {
  const kind = "reset-soft" as const;
  const base: Omit<GitActionPlan, "ok" | "message" | "cmd" | "run"> = { kind, applicable: pt.commitsCreated > 0 };
  if (!pt.headBefore.sha || !pt.headAfter.sha) {
    return { ...base, ok: false, message: t("git.noCommitToEnd"), run: async () => result(kind, "skipped", SKIP()) };
  }
  const cmd = `git reset --soft ${pt.headBefore.sha.slice(0, 12)}`;
  return {
    ...base,
    ok: true,
    cmd,
    warning: [pt.commitsPushed ? t("git.warnPushed") : "", pt.headAfter.ref === "HEAD" ? t("git.warnDetached") : ""].filter(Boolean).join(t("git.listSeparator")) || undefined,
    message: t("git.undoCommitDesc", { n: pt.commitsCreated }),
    run: async () => {
      const headNow = await deps.git.headInfo(project.root);
      if (headNow.sha !== pt.headAfter.sha) return result(kind, "refused", t("git.headMovedSince", { sha: headNow.sha?.slice(0, 12) ?? t("git.none") }));
      if (!(await deps.git.isAncestor(project.root, pt.headBefore.sha, pt.headAfter.sha))) return result(kind, "refused", t("git.notAncestor"));
      if (pt.mergesInRange > 0) return result(kind, "refused", t("git.hasMerge"));
      return WRITE_MUTEX.run(async () => {
        const r = await deps.git.run(project.root, ["reset", "--soft", pt.headBefore.sha!]);
        const out = r.code === 0 ? result(kind, "done", t("git.commitUndone", { n: pt.commitsCreated }), cmd) : result(kind, "failed", t("git.resetSoftFailed", { msg: r.stderr.toString("utf8").trim() }), cmd);
        await journal(deps.store, project.rel, out);
        return out;
      });
    },
  };
}

/** 切回原分支：git checkout -f <headBefore>（预检通过才用 -f） */
export async function planCheckoutBefore(deps: ActionDeps, project: Project, pt: ProjectTurn, step: PlanStep | undefined, untrackedFiles: "all" | "normal"): Promise<GitActionPlan> {
  const kind = "checkout" as const;
  const skip = { kind, applicable: pt.headMoved, ok: false, message: "", run: async () => result(kind, "skipped", SKIP()) };
  if (!pt.headMoved) return { ...skip, message: t("git.headNotMoved") };
  if (!pt.headBefore.sha) return { ...skip, message: t("git.unborn") };
  if (!(await deps.git.catFileExists(project.root, pt.headBefore.sha))) return { ...skip, message: t("git.commitGone") };

  const ref = pt.headBefore.ref;
  const branchExists = ref !== "HEAD" && (await deps.git.branchExists(project.root, ref));
  const target = branchExists ? ref : pt.headBefore.sha;
  const cmd = `git checkout -f ${target === pt.headBefore.sha ? target.slice(0, 12) : target}`;
  const warning = branchExists ? undefined : t("git.warnBranchGone");

  // 预检：当前脏文件必须都属于“本步待重写文件”或“轮次开始时的脏文件”
  const allowed = new Set<string>(pt.d0Paths);
  for (const f of step?.files ?? []) allowed.add(f.path);
  const now = await deps.git.statusPorcelain(project.root, untrackedFiles);
  const others = now.map((e) => e.path).filter((p) => !allowed.has(p));
  if (others.length > 0) {
    return {
      ...skip,
      ok: false,
      message: t("git.outsideChanges", { n: others.length, list: others.slice(0, 3).join(t("git.listSeparator")) }),
    };
  }
  return {
    kind,
    applicable: true,
    ok: true,
    cmd,
    warning,
    message: t("git.checkoutDesc", { ref: ref === "HEAD" ? "detached" : ref }),
    run: () =>
      WRITE_MUTEX.run(async () => {
        const r = await deps.git.run(project.root, ["checkout", "-f", target]);
        if (r.code !== 0) {
          const out = result(kind, "failed", t("git.checkoutFailed", { msg: r.stderr.toString("utf8").trim() }), cmd);
          await journal(deps.store, project.rel, out);
          return out;
        }
        const headNow = await deps.git.headInfo(project.root);
        const out =
          headNow.sha === pt.headBefore.sha
            ? result(kind, "done", branchExists ? t("git.switchedTo", { ref }) : t("git.switchedDetached", { sha: pt.headBefore.sha!.slice(0, 12) }), cmd)
            : result(kind, "failed", t("git.headMismatch", { sha: headNow.sha?.slice(0, 12) ?? t("git.none") }), cmd);
        await journal(deps.store, project.rel, out);
        return out;
      }),
  };
}

/** 恢复暂存区：git update-index -z --index-info（快照条目 + 多余条目的删除） */
export async function planRestoreIndex(deps: ActionDeps, project: Project, pt: ProjectTurn): Promise<GitActionPlan> {
  const kind = "restore-index" as const;
  const skip = { kind, applicable: pt.stagingChanged && pt.indexBefore !== null, ok: false, message: "", run: async () => result(kind, "skipped", SKIP()) };
  if (!pt.stagingChanged || !pt.indexBefore) return { ...skip, message: t("git.stagingUnchanged") };
  const nowRaw = await deps.git.indexRaw(project.root);
  if (sha256(nowRaw) !== pt.indexAfterFp) return { ...skip, message: t("git.indexChangedSince") };
  const snapshotRaw = await deps.store.getCompressed(pt.indexBefore);
  const snapshotPaths = new Set(parseIndexEntries(snapshotRaw).map((e) => e.path));
  const removals = parseIndexEntries(nowRaw).filter((e) => !snapshotPaths.has(e.path)).map((e) => e.path);
  const input = Buffer.concat([snapshotRaw, removals.length ? Buffer.from(removals.map((p) => `0 ${"0".repeat(40)}\t${p}\x00`).join(""), "utf8") : Buffer.alloc(0)]);
  const cmd = t("git.restoreIndexCmd", { n: parseIndexEntries(snapshotRaw).length, removals: removals.length ? t("git.removals", { n: removals.length }) : "" });
  return {
    kind,
    applicable: true,
    ok: true,
    cmd,
    message: t("git.restoreIndexDesc"),
    run: () =>
      WRITE_MUTEX.run(async () => {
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
