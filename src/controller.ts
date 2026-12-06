/**
 * 协调器：hook + 命令。本模块不直接操作 git；文件恢复在 restore.ts，唯一的写仓库动作在 git-actions.ts。
 * 上下文铁律：所有 hook 返回 undefined（input 返回 {action:"continue"}），只用 appendEntry 存 custom entry。
 */
import { Capture } from "./capture.ts";
import { DEFAULT_SETTINGS, isFeatureEnabled, resolveStorage, setEnabledFlag } from "./config.ts";
import { fileLabel, renderFilePatch, summarizeTurn } from "./diff.ts";
import { GitRunner } from "./git.ts";
import { planCheckoutBefore, planRestoreIndex, planUndoCommit, rescueSnapshot, type ActionDeps, type GitActionPlan } from "./git-actions.ts";
import { log } from "./logging.ts";
import { appliedTurns, applySteps, branchIds, buildPlan, checkSteps, describeConflicts, describeSummary, planHasFiles, projectByRel, recoverJournal, stepsForTurn, summarizeFileChanges } from "./restore.ts";
import { Store } from "./store.ts";
import { projectTurnHasGitChanges, turnHasChanges, type PlanStep, type Project, type ProjectTurn, type RedoItem, type Scope, type Settings, type Storage, type TurnRecord, type UndoMode } from "./types.ts";
import { normalizePrompt, truncateText } from "./util.ts";
import { UNDO_OPTIONS, confirmAction, hasUI, notify, selectChoice, setStatus, showPatch, type CtxLike } from "./ui.ts";
import { resolveScope } from "./workspace.ts";

export const ANCHOR_TURN = "wsfp:turn";
export const ANCHOR_REDO = "wsfp:redo";

export interface SessionEntry {
  id: string;
  parentId?: string;
  type: string;
  message?: { role?: string; content?: unknown };
  customType?: string;
  data?: unknown;
}

export interface SessionManagerLike {
  getSessionId(): string;
  getSessionDir(): string;
  getBranch(leafId?: string): SessionEntry[];
  getLeafId(): string;
  getEntries(): SessionEntry[];
}

export interface PiCtx extends CtxLike {
  sessionManager: SessionManagerLike;
  waitForIdle(): Promise<void>;
  navigateTree(targetId: string, opts?: { summarize?: boolean }): Promise<unknown>;
  isProjectTrusted?(): boolean;
}

export interface PiLike {
  on(event: string, handler: (event: unknown, ctx: PiCtx) => unknown): void;
  registerCommand(name: string, def: {
    description: string;
    handler: (args: string, ctx: PiCtx) => Promise<void> | void;
    getArgumentCompletions?: (prefix: string) => Array<{ value: string; label?: string }> | null;
  }): void;
  appendEntry(customType: string, data: unknown): unknown;
}

export interface InputEvent {
  text: string;
  source?: string;
  streamingBehavior?: string;
}

export interface TreePreparationEvent {
  preparation: { targetId: string; oldLeafId?: string };
}

interface NavState {
  skipFiles: boolean;
  steps?: PlanStep[];
}

export interface SessionState {
  sessionId: string;
  cwd: string;
  ready: boolean;
  reason?: string;
  scope: Scope | null;
  storage: Storage | null;
  store: Store | null;
  git: GitRunner | null;
  capture: Capture | null;
  settings: Settings;
  enabled: boolean;
  turns: TurnRecord[];
  seq: number;
  redo: RedoItem[];
  pendingPrompt: string;
  nav: NavState | null;
  pendingIndexPlans: Array<{ project: Project; plan: GitActionPlan }> | null;
}

function entryText(entry: SessionEntry): string {
  const c = entry.message?.content;
  if (typeof c === "string") return normalizePrompt(c);
  if (Array.isArray(c)) return normalizePrompt(c.map((p) => (p && typeof p === "object" && (p as { type?: string }).type === "text" ? String((p as { text?: string }).text ?? "") : "")).join(" "));
  return "";
}

function findUserEntry(branch: SessionEntry[], prompt: string): SessionEntry | undefined {
  const want = normalizePrompt(prompt);
  const users = branch.filter((e) => e.type === "message" && e.message?.role === "user");
  return users.findLast((e) => entryText(e) === want) ?? users.at(-1);
}

function anchorOf(turn: TurnRecord): Record<string, unknown> {
  return {
    id: turn.id,
    seq: turn.seq,
    userEntryId: turn.userEntryId,
    beforeLeafId: turn.beforeLeafId,
    finalLeafId: turn.finalLeafId,
    prompt: turn.prompt,
    files: turn.projects.reduce((n, p) => n + p.files.length, 0),
    headMoved: turn.projects.some((p) => p.headMoved),
    commitsCreated: turn.projects.reduce((n, p) => n + p.commitsCreated, 0),
    stagingChanged: turn.projects.some((p) => p.stagingChanged),
  };
}

function parseRedo(data: unknown): RedoItem[] {
  if (!Array.isArray(data)) return [];
  return data.filter((x) => x && typeof x === "object" && typeof (x as RedoItem).turnId === "string") as RedoItem[];
}

function describeTurn(turn: TurnRecord): string {
  const lines: string[] = [];
  for (const pt of turn.projects) {
    const where = pt.project === "." ? "" : `${pt.project}/`;
    const count = pt.files.length > 0 ? summarizeFileChanges(pt.files) : "无文件变化";
    lines.push(`${where}${count}`);
    if (pt.unavailablePaths.length) lines.push(`  ⚠ ${pt.unavailablePaths.length} 个文件的轮前内容不可得，撤销时会跳过`);
    if (pt.headMoved) lines.push(`  HEAD：${pt.headBefore.ref === "HEAD" ? pt.headBefore.sha?.slice(0, 12) ?? "无" : pt.headBefore.ref} → ${pt.headAfter.ref === "HEAD" ? pt.headAfter.sha?.slice(0, 12) ?? "无" : pt.headAfter.ref}`);
    if (pt.commitsCreated > 0) lines.push(`  新提交：${pt.commitsCreated}${pt.commitsPushed ? "（可能已推送）" : ""}`);
    if (pt.stagingChanged) lines.push("  暂存区：有变化");
    if (pt.stashChanged) lines.push("  stash：有变化");
    if (pt.inProgressAfter.length) lines.push(`  进行中：${pt.inProgressAfter.join(", ")}`);
  }
  return lines.join("\n");
}

const ACTION_TITLE: Record<GitActionPlan["kind"], string> = {
  "reset-soft": "撤销提交",
  checkout: "切回原分支",
  "restore-index": "恢复暂存区",
};

export class Runtime {
  private states = new Map<string, SessionState>();
  private readonly inFlight = new Set<Promise<void>>();

  private readonly pi: PiLike;
  private readonly configDirName: string;

  constructor(pi: PiLike, configDirName: string) {
    this.pi = pi;
    this.configDirName = configDirName;
  }

  private state(ctx: PiCtx): SessionState {
    const sessionId = ctx.sessionManager.getSessionId();
    let st = this.states.get(sessionId);
    if (!st) {
      st = {
        sessionId,
        cwd: ctx.cwd,
        ready: false,
        scope: null,
        storage: null,
        store: null,
        git: null,
        capture: null,
        settings: { ...DEFAULT_SETTINGS },
        enabled: true,
        turns: [],
        seq: 0,
        redo: [],
        pendingPrompt: "",
        nav: null,
        pendingIndexPlans: null,
      };
      this.states.set(sessionId, st);
    }
    return st;
  }

  private warn(ctx: PiCtx, message: string): void {
    notify(ctx, message, "warning");
    void log(`warn: ${message}`);
  }

  private updateStatus(ctx: PiCtx): void {
    const st = this.state(ctx);
    if (!st.ready || !st.scope) {
      setStatus(ctx, undefined);
      return;
    }
    if (!st.enabled) {
      setStatus(ctx, "⟲ wh:off");
      return;
    }
    const ids = branchIds(ctx.sessionManager.getBranch());
    const turns = appliedTurns(st.turns, ids).filter(turnHasChanges);
    const git = turns.at(-1)?.projects.some(projectTurnHasGitChanges) ? " ⚠git" : "";
    setStatus(ctx, turns.length ? `⟲ wh:${turns.length}${git}` : "⟲ wh");
  }

  private async persistRedo(st: SessionState): Promise<void> {
    this.pi.appendEntry(ANCHOR_REDO, st.redo);
  }

  // ---------------- session 生命周期 ----------------

  private async initSession(ctx: PiCtx): Promise<void> {
    const st = this.state(ctx);
    try {
      const git = new GitRunner(DEFAULT_SETTINGS.gitTimeoutMs, DEFAULT_SETTINGS.maxConcurrency);
      const scope = await resolveScope(ctx.cwd, git);
      const storage = await resolveStorage(scope.workspaceRoot, this.configDirName, { trusted: ctx.isProjectTrusted?.() ?? true });
      git.configure(storage.settings.gitTimeoutMs, storage.settings.maxConcurrency);
      st.git = git;
      st.scope = scope;
      st.storage = storage;
      st.settings = storage.settings;
      if (scope.kind === "none") {
        st.ready = false;
        st.reason = scope.reason;
        this.updateStatus(ctx);
        return;
      }
      const store = new Store(storage.stateDir, st.sessionId);
      await store.init();
      st.store = store;
      st.enabled = await isFeatureEnabled(storage);
      st.capture = new Capture(scope, git, store, storage.settings, (m) => this.warn(ctx, m));
      st.turns = await store.loadTurns();
      st.seq = st.turns.reduce((n, t) => Math.max(n, t.seq), 0);
      // 锚点对账：文件里丢失的轮次用锚点重建空壳（保持分支归属）
      const known = new Set(st.turns.map((t) => t.id));
      for (const e of ctx.sessionManager.getEntries()) {
        if (e.type !== "custom") continue;
        if (e.customType === ANCHOR_REDO) st.redo = parseRedo(e.data);
        if (e.customType === ANCHOR_TURN && e.data && typeof e.data === "object") {
          const d = e.data as Partial<TurnRecord>;
          if (typeof d.id === "string" && !known.has(d.id)) {
            st.turns.push({ ...(d as TurnRecord), sessionId: st.sessionId, projects: [], settledAt: "", startedAt: "" });
            st.seq = Math.max(st.seq, d.seq ?? 0);
          }
        }
      }
      const recovered = await recoverJournal(store);
      if (recovered) notify(ctx, `检测到上次未完成的文件恢复，已续做：${describeSummary(recovered)}`, "warning");
      await store.cleanupOldSessions(st.settings.retainSessions);
      st.ready = true;
      this.updateStatus(ctx);
      if (scope.skipped.length) this.warn(ctx, `以下项目不是可用的 git 工作树，已跳过：${scope.skipped.join(", ")}`);
      void log(`session_start ok scope=${scope.kind} projects=${scope.projects.length} enabled=${st.enabled}`);
    } catch (error) {
      st.ready = false;
      st.reason = (error as Error).message;
      this.warn(ctx, `workspace-history-for-pi 初始化失败：${st.reason}`);
    }
  }

  /** 结束当前轮的观察并记录；capture.settle 自身是幂等的（没有进行中的轮次则什么都不做） */
  private finishTurn(ctx: PiCtx): Promise<void> {
    const st = this.state(ctx);
    if (!st.capture || !st.store) return Promise.resolve();
    const p = (async () => {
      const capture = st.capture!;
      if (!capture.active) return;
      try {
        const turn = await capture.settle({
          seq: ++st.seq,
          sessionId: st.sessionId,
          prompt: capture.currentPrompt,
          userEntryId: "",
          beforeLeafId: "",
          finalLeafId: "",
        });
        if (!turn) {
          this.updateStatus(ctx);
          return;
        }
        const branch = ctx.sessionManager.getBranch();
        const user = findUserEntry(branch, turn.prompt);
        if (user) {
          turn.userEntryId = user.id;
          turn.beforeLeafId = user.parentId ?? "";
        } else {
          turn.userEntryId = branch.at(-1)?.id ?? "";
          turn.beforeLeafId = branch.at(-2)?.id ?? "";
        }
        turn.finalLeafId = ctx.sessionManager.getLeafId();
        st.turns.push(turn);
        await st.store!.appendTurn(turn);
        this.pi.appendEntry(ANCHOR_TURN, anchorOf(turn));
        this.updateStatus(ctx);
        void log(`turn recorded seq=${turn.seq} files=${turn.projects.reduce((n, p) => n + p.files.length, 0)}`);
      } catch (error) {
        this.warn(ctx, `记录本轮改动失败：${(error as Error).message}`);
      }
    })().finally(() => this.inFlight.delete(p));
    this.inFlight.add(p);
    return p;
  }

  /** 等待后台的轮末记录全部完成（测试与非 TUI 宿主使用） */
  async whenSettled(ctx: PiCtx): Promise<void> {
    await this.settlePending();
  }

  /** 命令与 /tree 导航前，先等后台的轮末记录完成 */
  private async settlePending(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  // ---------------- hooks ----------------

  onSessionStart = async (_event: unknown, ctx: PiCtx): Promise<void> => {
    await this.initSession(ctx);
  };

  onSessionShutdown = async (_event: unknown, ctx: PiCtx): Promise<void> => {
    const st = this.state(ctx);
    if (st.capture) await st.capture.waitBefore().catch(() => undefined);
    await this.finishTurn(ctx).catch(() => undefined);
  };

  onInput = async (event: InputEvent, ctx: PiCtx): Promise<{ action: "continue" } | undefined> => {
    const st = this.state(ctx);
    if (!st.ready || !st.enabled || !st.capture) return { action: "continue" };
    const text = event?.text ?? "";
    if (event?.source === "extension" || text.trimStart().startsWith("/")) return { action: "continue" };
    if (event?.streamingBehavior) return { action: "continue" };
    st.pendingPrompt = text;
    st.capture.beginBefore(text);
    void log(`input: before observation started`);
    return { action: "continue" };
  };

  onTurnStart = async (event: { prompt?: string }, ctx: PiCtx): Promise<void> => {
    const st = this.state(ctx);
    if (!st.ready || !st.enabled || !st.capture) return;
    if (st.capture.active) return;
    const prompt = event?.prompt ?? st.pendingPrompt;
    if (!prompt || prompt.trimStart().startsWith("/")) return;
    st.capture.beginBefore(prompt);
  };

  onToolCall = async (_event: unknown, ctx: PiCtx): Promise<void> => {
    const st = this.state(ctx);
    if (!st.capture) return;
    try {
      await st.capture.waitBefore();
    } catch {
      // 失败已在 beginBefore 中提示
    }
  };

  onAgentSettled = (event: { aborted?: boolean }, ctx: PiCtx): Promise<void> | undefined => {
    const st = this.state(ctx);
    if (!st.ready || !st.capture || !st.capture.active) return undefined;
    const p = this.finishTurn(ctx);
    if (ctx.mode !== "tui" && !event?.aborted) return p;
    void p;
    return undefined;
  };

  onSessionBeforeTree = async (event: TreePreparationEvent, ctx: PiCtx): Promise<{ cancel: true } | undefined> => {
    const st = this.state(ctx);
    if (!st.ready || !st.enabled || !st.scope) return undefined;
    if (st.nav) return undefined;
    await this.settlePending();
    const targetId = event?.preparation?.targetId;
    if (!targetId) return undefined;
    const oldLeafId = event.preparation.oldLeafId ?? ctx.sessionManager.getLeafId();
    const fromIds = branchIds(ctx.sessionManager.getBranch(oldLeafId));
    const toIds = branchIds(ctx.sessionManager.getBranch(targetId));
    const steps = buildPlan(st.turns, fromIds, toIds, st.scope);
    if (!planHasFiles(steps)) return undefined;
    const gitRounds = new Set(steps.filter((s) => st.turns.find((t) => t.id === s.turnId)?.projects.some(projectTurnHasGitChanges)).map((s) => s.seq)).size;
    const title = `切换对话位置${gitRounds ? `（涉及 ${gitRounds} 轮 git 状态变化，/tree 不执行 git 动作）` : ""}`;
    if (!hasUI(ctx)) {
      const conflicts = await checkSteps(steps, st.scope);
      st.nav = conflicts.length ? { skipFiles: true } : { skipFiles: false, steps };
      if (conflicts.length) this.warn(ctx, `文件未跟随对话恢复：${describeConflicts(conflicts)}`);
      return undefined;
    }
    const choice = await selectChoice(ctx, title, [UNDO_OPTIONS.filesConv, UNDO_OPTIONS.conv, UNDO_OPTIONS.cancel]);
    if (!choice || choice === UNDO_OPTIONS.cancel) return { cancel: true };
    if (choice === UNDO_OPTIONS.conv) {
      st.nav = { skipFiles: true };
      return undefined;
    }
    const conflicts = await checkSteps(steps, st.scope);
    if (conflicts.length) {
      notify(ctx, describeConflicts(conflicts), "warning");
      const c2 = await selectChoice(ctx, "文件无法同步恢复，继续切换对话？", [UNDO_OPTIONS.conv, UNDO_OPTIONS.cancel]);
      if (!c2 || c2 === UNDO_OPTIONS.cancel) return { cancel: true };
      st.nav = { skipFiles: true };
      return undefined;
    }
    st.nav = { skipFiles: false, steps };
    return undefined;
  };

  onSessionTree = async (_event: unknown, ctx: PiCtx): Promise<void> => {
    const st = this.state(ctx);
    const nav = st.nav;
    st.nav = null;
    if (!nav || nav.skipFiles || !nav.steps || !st.store || !st.scope) return;
    try {
      const summary = await applySteps(nav.steps, st.scope, st.store);
      notify(ctx, `文件已跟随对话恢复：${describeSummary(summary)}`);
    } catch (error) {
      this.warn(ctx, `恢复文件失败：${(error as Error).message}`);
    }
    this.updateStatus(ctx);
  };

  // ---------------- 命令 ----------------

  private cmdUndo = async (args: string, ctx: PiCtx): Promise<void> => {
    await ctx.waitForIdle();
    const st = this.state(ctx);
    await this.settlePending();
    if (!st.ready || !st.scope || !st.store || !st.git) {
      notify(ctx, `workspace-history-for-pi 不可用：${st.reason ?? "未初始化"}`, "warning");
      return;
    }
    if (!st.enabled) {
      notify(ctx, "已关闭（/workspace-history on 开启）", "warning");
      return;
    }
    const flags = parseFlags(args);
    const ids = branchIds(ctx.sessionManager.getBranch());
    const undone = new Set(st.redo.map((r) => r.turnId));
    const turn = appliedTurns(st.turns, ids).filter((t) => turnHasChanges(t) && !undone.has(t.id)).at(-1);
    if (!turn) {
      notify(ctx, "没有可撤销的 agent 操作");
      return;
    }
    const hasGit = st.settings.gitActions && turn.projects.some(projectTurnHasGitChanges);
    const options = [UNDO_OPTIONS.filesConv, UNDO_OPTIONS.conv, UNDO_OPTIONS.files];
    if (hasGit) options.push(UNDO_OPTIONS.filesConvGit);
    let mode: UndoMode;
    if (!hasUI(ctx)) {
      mode = flags.convOnly ? "conv" : flags.filesOnly ? "files" : hasGit && flags.git ? "files+conv+git" : "files+conv";
    } else {
      const choice = await selectChoice(ctx, `撤销第 ${turn.seq} 轮：${truncateText(turn.prompt, 50)}\n${describeTurn(turn)}`, [...options, UNDO_OPTIONS.cancel]);
      if (!choice || choice === UNDO_OPTIONS.cancel) return;
      mode = choice === UNDO_OPTIONS.conv ? "conv" : choice === UNDO_OPTIONS.files ? "files" : choice === UNDO_OPTIONS.filesConvGit ? "files+conv+git" : "files+conv";
    }

    const steps = stepsForTurn(turn, "undo", st.scope);
    if (mode.includes("files")) {
      const conflicts = await checkSteps(steps, st.scope);
      if (conflicts.length) {
        notify(ctx, describeConflicts(conflicts), "warning");
        return;
      }
    }

    const deps: ActionDeps = { git: st.git, store: st.store };
    const uf = st.settings.untrackedFiles;
    const autoYes = !hasUI(ctx);
    if (mode === "files+conv+git") {
      const rescue = await rescueSnapshot(deps, st.scope.projects, uf);
      if (rescue) notify(ctx, `已保存救援副本：${rescue.dir}（${rescue.files} 个文件）`);
      // 暂存区的预检要在任何 git 动作之前做（指纹会随我们的 checkout/reset 变化），执行放在文件恢复之后
      const indexPlans: Array<{ project: Project; plan: GitActionPlan }> = [];
      for (const pt of turn.projects) {
        const project = projectByRel(st.scope, pt.project);
        if (!project) continue;
        const plan = await planRestoreIndex(deps, project, pt);
        if (!plan.applicable) continue;
        if (!plan.ok) this.warn(ctx, `跳过「恢复暂存区」：${plan.message}`);
        else indexPlans.push({ project, plan });
      }
      let failed = false;
      for (const pt of turn.projects) {
        const project = projectByRel(st.scope, pt.project);
        if (!project) continue;
        const step = steps.find((s) => s.project.rel === pt.project);
        const plans: GitActionPlan[] = [planUndoCommit(deps, project, pt), await planCheckoutBefore(deps, project, pt, step, uf)];
        for (const plan of plans) {
          if (!plan.applicable) continue;
          if (!plan.ok) {
            this.warn(ctx, `跳过「${ACTION_TITLE[plan.kind]}」：${plan.message}`);
            continue;
          }
          if (!(await confirmAction(ctx, `${ACTION_TITLE[plan.kind]}`, `${plan.message}\n将执行：${plan.cmd}${plan.warning ? `\n⚠ ${plan.warning}` : ""}`))) continue;
          if (plan.warning && !(await confirmAction(ctx, "再次确认", plan.warning))) continue;
          const r = await plan.run();
          notify(ctx, `${ACTION_TITLE[r.kind]}：${r.message}`, r.status === "done" ? "info" : "warning");
          if (r.status === "failed") failed = true;
          if (failed) break;
        }
        if (failed) break;
      }
      st.pendingIndexPlans = failed ? [] : indexPlans;
    }

    if (mode.includes("files")) {
      const summary = await applySteps(steps, st.scope, st.store);
      notify(ctx, `已恢复文件：${describeSummary(summary)}`);
    }

    if (mode === "files+conv+git" && st.pendingIndexPlans) {
      for (const { plan } of st.pendingIndexPlans) {
        if (autoYes || (await confirmAction(ctx, "恢复暂存区", `${plan.message}\n将执行：${plan.cmd}`))) {
          const r = await plan.run();
          notify(ctx, `恢复暂存区：${r.message}`, r.status === "done" ? "info" : "warning");
        }
      }
      st.pendingIndexPlans = null;
    }

    if (mode.includes("conv")) {
      st.nav = { skipFiles: true };
      try {
        await ctx.navigateTree(turn.beforeLeafId, { summarize: false });
      } catch (error) {
        this.warn(ctx, `对话回退失败：${(error as Error).message}`);
      } finally {
        st.nav = null;
      }
      try {
        ctx.ui.setEditorText?.(turn.prompt);
      } catch {
        // ignore
      }
    }

    st.redo.push({ turnId: turn.id, mode });
    await this.persistRedo(st);
    this.updateStatus(ctx);
    if (mode !== "files+conv+git") this.suggestGitCommands(ctx, turn, mode);
  };

  private suggestGitCommands(ctx: PiCtx, turn: TurnRecord, mode: UndoMode): void {
    const hints: string[] = [];
    for (const pt of turn.projects) {
      const where = pt.project === "." ? "" : `${pt.project}/`;
      if (pt.commitsCreated > 0 && pt.headBefore.sha) hints.push(`${where}git reset --soft ${pt.headBefore.sha.slice(0, 12)}   # 撤销本轮提交（不动文件）`);
      if (pt.headMoved && pt.headBefore.sha) hints.push(`${where}git checkout ${pt.headBefore.ref !== "HEAD" && pt.headBefore.ref ? pt.headBefore.ref : pt.headBefore.sha.slice(0, 12)}   # 切回轮前 HEAD`);
      if (pt.stagingChanged) hints.push(`${where}git reset -q   # 暂存区回到 HEAD（不改工作区）`);
    }
    if (hints.length) notify(ctx, `本轮改动过 git 状态（${mode}模式不处理），需要时可手动执行：\n  ${hints.join("\n  ")}`, "info");
  }

  private cmdRedo = async (_args: string, ctx: PiCtx): Promise<void> => {
    await ctx.waitForIdle();
    const st = this.state(ctx);
    await this.settlePending();
    if (!st.ready || !st.store) return;
    if (!st.enabled) {
      notify(ctx, "已关闭（/workspace-history on 开启）", "warning");
      return;
    }
    const item = st.redo.at(-1);
    if (!item) {
      notify(ctx, "没有可重做的操作");
      return;
    }
    const turn = st.turns.find((t) => t.id === item.turnId);
    if (!turn) {
      st.redo.pop();
      await this.persistRedo(st);
      notify(ctx, "找不到对应的轮次记录，已清除该重做项", "warning");
      return;
    }
    const steps = stepsForTurn(turn, "redo", st.scope!);
    if (item.mode.includes("files")) {
      const conflicts = await checkSteps(steps, st.scope!);
      if (conflicts.length) {
        notify(ctx, `无法重做。${describeConflicts(conflicts)}`, "warning");
        return;
      }
      const summary = await applySteps(steps, st.scope!, st.store);
      notify(ctx, `已重做文件：${describeSummary(summary)}`);
    }
    if (item.mode.includes("conv")) {
      st.nav = { skipFiles: true };
      try {
        await ctx.navigateTree(turn.finalLeafId, { summarize: false });
      } catch (error) {
        this.warn(ctx, `对话前移失败：${(error as Error).message}`);
      } finally {
        st.nav = null;
      }
    }
    st.redo.pop();
    await this.persistRedo(st);
    this.updateStatus(ctx);
  };

  private cmdDiff = async (args: string, ctx: PiCtx): Promise<void> => {
    await ctx.waitForIdle();
    const st = this.state(ctx);
    await this.settlePending();
    if (!st.ready || !st.store || !st.git) {
      notify(ctx, `workspace-history-for-pi 不可用：${st.reason ?? "未初始化"}`, "warning");
      return;
    }
    const raw = args.trim();
    const n = raw === "" ? 1 : parseInt(raw, 10);
    if (!Number.isInteger(n) || n < 1) {
      notify(ctx, "用法：/diff [n] —— n 表示往前数第 n 个有文件变化的 agent 操作，默认 1", "warning");
      return;
    }
    const ids = branchIds(ctx.sessionManager.getBranch());
    const turns = appliedTurns(st.turns, ids).filter((t) => t.projects.some((p) => p.files.length > 0));
    const turn = turns[turns.length - n];
    if (!turn) {
      notify(ctx, turns.length === 0 ? "当前分支上还没有带文件改动的 agent 操作。" : `当前分支只有 ${turns.length} 个带文件改动的操作。`, "info");
      return;
    }
    const diff = await summarizeTurn(st.store, st.git, turn);
    const header = `第 ${turn.seq} 轮：${truncateText(turn.prompt, 60)}`;
    const body = diff.files.map((e, i) => fileLabel(e, i));
    notify(ctx, [header, ...body].join("\n"));
    if (!hasUI(ctx)) return;
    const choice = await selectChoice(ctx, header, [...diff.files.map((_, i) => fileLabel(diff.files[i], i)), UNDO_OPTIONS.back]);
    if (!choice || choice === UNDO_OPTIONS.back) return;
    const idx = diff.files.findIndex((_, i) => fileLabel(diff.files[i], i) === choice);
    const entry = diff.files[idx];
    if (!entry) return;
    const lines = await renderFilePatch(st.store, st.git, entry);
    await showPatch(ctx, header, entry.project === "." ? entry.file.path : `${entry.project}/${entry.file.path}`, lines);
  };

  private cmdWorkspaceHistory = async (args: string, ctx: PiCtx): Promise<void> => {
    const st = this.state(ctx);
    if (!st.ready || !st.storage) {
      notify(ctx, `Workspace history：不可用（${st.reason ?? "未初始化"}）`, "warning");
      return;
    }
    const sub = args.trim().toLowerCase();
    if (sub === "on" || sub === "off") {
      const enabled = sub === "on";
      await setEnabledFlag(st.storage, enabled);
      st.enabled = enabled;
      this.updateStatus(ctx);
      notify(ctx, enabled ? "Workspace history：已开启（本项目）" : "Workspace history：已关闭（本项目）——停止记录，/undo /redo 与 /tree 文件联动停用；/diff 仍可查看历史");
      return;
    }
    if (sub !== "" && sub !== "status") {
      notify(ctx, "用法：/workspace-history on|off|status", "warning");
      return;
    }
    const ids = branchIds(ctx.sessionManager.getBranch());
    const turns = appliedTurns(st.turns, ids);
    const last = turns.filter(turnHasChanges).at(-1);
    const lines = [
      `Workspace history：${st.enabled ? "开启" : "关闭（本项目）"}${st.settings.gitActions ? "" : "，git 动作已禁用"}`,
      st.scope ? `作用域：${st.scope.kind === "repo" ? "repo 工作区" : "git 仓库"} ${st.scope.workspaceRoot}，${st.scope.projects.length} 个项目（${st.scope.projects.map((p) => p.rel).join(", ")}）` : "作用域：无",
      `存储：${st.storage.stateDir}`,
      `当前分支：${turns.length} 轮已记录${last ? `，最近一轮有 ${last.projects.reduce((n, p) => n + p.files.length, 0)} 个文件变化${last.projects.some(projectTurnHasGitChanges) ? "，含 git 状态变化" : ""}` : ""}`,
    ];
    if (st.scope?.skipped.length) lines.push(`已跳过项目：${st.scope.skipped.join(", ")}`);
    notify(ctx, lines.join("\n"));
  };

  // ---------------- 注册 ----------------

  register(): void {
    this.pi.on("session_start", this.onSessionStart);
    this.pi.on("session_shutdown", this.onSessionShutdown);
    this.pi.on("input", this.onInput);
    this.pi.on("turn_start", this.onTurnStart);
    this.pi.on("tool_call", this.onToolCall);
    this.pi.on("agent_settled", this.onAgentSettled);
    this.pi.on("session_before_tree", this.onSessionBeforeTree);
    this.pi.on("session_tree", this.onSessionTree);

    this.pi.registerCommand("undo", {
      description: "撤销最近一轮 agent 的文件改动（可选同时回退对话与 git 状态）",
      handler: this.cmdUndo,
      getArgumentCompletions: (prefix) => ["--files-only", "--conv-only", "--git"].filter((f) => f.startsWith(prefix)).map((value) => ({ value })),
    });
    this.pi.registerCommand("redo", {
      description: "重做上一次撤销",
      handler: this.cmdRedo,
    });
    this.pi.registerCommand("diff", {
      description: "查看第 n 个（默认 1）agent 操作的文件差异",
      handler: this.cmdDiff,
    });
    this.pi.registerCommand("workspace-history", {
      description: "本项目开关与状态：on | off | status",
      handler: this.cmdWorkspaceHistory,
      getArgumentCompletions: (prefix) => ["on", "off", "status"].filter((f) => f.startsWith(prefix)).map((value) => ({ value })),
    });
  }
}

function parseFlags(args: string): { filesOnly: boolean; convOnly: boolean; git: boolean } {
  const t = args.split(/\s+/);
  return { filesOnly: t.includes("--files-only"), convOnly: t.includes("--conv-only"), git: t.includes("--git") };
}

export function createExtension(pi: PiLike, configDirName: string): Runtime {
  const rt = new Runtime(pi, configDirName);
  rt.register();
  return rt;
}
