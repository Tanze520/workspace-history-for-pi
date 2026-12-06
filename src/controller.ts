/**
 * 协调器：hook + 命令。本模块不直接操作 git；文件恢复在 restore.ts，唯一的写仓库动作在 git-actions.ts。
 * 上下文铁律：所有 hook 返回 undefined（input 返回 {action:"continue"}），只用 appendEntry 存 custom entry。
 * 文案全部经 i18n.t()，语言由 /workspace-history lang zh|en 切换。
 */
import { Capture } from "./capture.ts";
import { DEFAULT_SETTINGS, isFeatureEnabled, resolveLanguage, resolveStorage, setEnabledFlag, setLanguageFlag } from "./config.ts";
import { fileLabel, renderFilePatch, summarizeTurn } from "./diff.ts";
import { GitRunner } from "./git.ts";
import { planCheckoutBefore, planRestoreIndex, planUndoCommit, rescueSnapshot, type ActionDeps, type GitActionPlan } from "./git-actions.ts";
import { getLang, isLang, setLang, t } from "./i18n.ts";
import { log } from "./logging.ts";
import { appliedTurns, applySteps, branchIds, buildPlan, checkSteps, describeConflicts, describeSummary, planHasFiles, projectByRel, recoverJournal, stepsForTurn, summarizeFileChanges } from "./restore.ts";
import { Store } from "./store.ts";
import { projectTurnHasGitChanges, turnHasChanges, type PlanStep, type Project, type ProjectTurn, type RedoItem, type Scope, type Settings, type Storage, type TurnRecord, type UndoMode } from "./types.ts";
import { normalizePrompt, truncateText } from "./util.ts";
import { UNDO_OPTIONS, confirmAction, hasUI, notify, selectChoice, setStatus, showPatch, undoLabels, type CtxLike } from "./ui.ts";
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
    lines.push(`${where}${pt.files.length > 0 ? summarizeFileChanges(pt.files) : t("changes.none")}`);
    if (pt.unavailablePaths.length) lines.push(`  ${t("turn.unavailable", { n: pt.unavailablePaths.length })}`);
    if (pt.headMoved) lines.push(`  ${t("turn.head", { a: headLabel(pt.headBefore), b: headLabel(pt.headAfter) })}`);
    if (pt.commitsCreated > 0) lines.push(`  ${t("turn.commits", { n: pt.commitsCreated, pushed: pt.commitsPushed ? t("turn.pushed") : "" })}`);
    if (pt.stagingChanged) lines.push(`  ${t("turn.staging")}`);
    if (pt.stashChanged) lines.push(`  ${t("turn.stash")}`);
    if (pt.inProgressAfter.length) lines.push(`  ${t("turn.inProgress", { list: pt.inProgressAfter.join(", ") })}`);
  }
  return lines.join("\n");
}

function headLabel(h: { ref: string; sha: string | null }): string {
  return h.ref === "HEAD" ? h.sha?.slice(0, 12) ?? t("git.none") : h.ref;
}

function actionTitle(kind: GitActionPlan["kind"]): string {
  return t(`action.${kind}`);
}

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

  /** 等待后台的轮末记录全部完成（测试与非 TUI 宿主使用） */
  async whenSettled(ctx: PiCtx): Promise<void> {
    await this.settlePending();
  }

  /** 命令与 /tree 导航前，先等后台的轮末记录完成 */
  private async settlePending(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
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
      setLang(await resolveLanguage(storage));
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
      st.seq = st.turns.reduce((n, tp) => Math.max(n, tp.seq), 0);
      // 锚点对账：文件里丢失的轮次用锚点重建空壳（保持分支归属）
      const known = new Set(st.turns.map((tp) => tp.id));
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
      if (recovered) notify(ctx, t("init.recovered", { summary: describeSummary(recovered) }), "warning");
      await store.cleanupOldSessions(st.settings.retainSessions);
      st.ready = true;
      this.updateStatus(ctx);
      if (scope.skipped.length) this.warn(ctx, t("init.skipped", { list: scope.skipped.join(", ") }));
      void log(`session_start ok scope=${scope.kind} projects=${scope.projects.length} enabled=${st.enabled} lang=${getLang()}`);
    } catch (error) {
      st.ready = false;
      st.reason = (error as Error).message;
      this.warn(ctx, t("init.failed", { msg: st.reason }));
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
        void log(`turn recorded seq=${turn.seq} files=${turn.projects.reduce((n, pp) => n + pp.files.length, 0)}`);
      } catch (error) {
        this.warn(ctx, t("settle.failed", { msg: (error as Error).message }));
      }
    })().finally(() => this.inFlight.delete(p));
    this.inFlight.add(p);
    return p;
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
    const gitRounds = new Set(steps.filter((s) => st.turns.find((tp) => tp.id === s.turnId)?.projects.some(projectTurnHasGitChanges)).map((s) => s.seq)).size;
    const title = t("tree.title", { note: gitRounds ? t("tree.titleNote", { n: gitRounds }) : "" });
    if (!hasUI(ctx)) {
      const conflicts = await checkSteps(steps, st.scope);
      st.nav = conflicts.length ? { skipFiles: true } : { skipFiles: false, steps };
      if (conflicts.length) this.warn(ctx, t("tree.notFollowed", { conflicts: describeConflicts(conflicts) }));
      return undefined;
    }
    const L = undoLabels();
    const choice = await selectChoice(ctx, title, [L.filesConv, L.conv, L.cancel]);
    if (!choice || choice === L.cancel) return { cancel: true };
    if (choice === L.conv) {
      st.nav = { skipFiles: true };
      return undefined;
    }
    const conflicts = await checkSteps(steps, st.scope);
    if (conflicts.length) {
      notify(ctx, describeConflicts(conflicts), "warning");
      const c2 = await selectChoice(ctx, t("tree.conflictQuestion"), [L.conv, L.cancel]);
      if (!c2 || c2 === L.cancel) return { cancel: true };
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
      notify(ctx, t("tree.followed", { summary: describeSummary(summary) }));
    } catch (error) {
      this.warn(ctx, t("tree.restoreFailed", { msg: (error as Error).message }));
    }
    this.updateStatus(ctx);
  };

  // ---------------- 命令 ----------------

  private unavailableMessage(st: SessionState): string {
    return t("common.unavailable", { reason: st.reason ?? t("common.notInitialized") });
  }

  private cmdUndo = async (args: string, ctx: PiCtx): Promise<void> => {
    await ctx.waitForIdle();
    const st = this.state(ctx);
    await this.settlePending();
    if (!st.ready || !st.scope || !st.store || !st.git) {
      notify(ctx, this.unavailableMessage(st), "warning");
      return;
    }
    if (!st.enabled) {
      notify(ctx, t("common.disabled"), "warning");
      return;
    }
    const flags = parseFlags(args);
    const ids = branchIds(ctx.sessionManager.getBranch());
    const undone = new Set(st.redo.map((r) => r.turnId));
    const turn = appliedTurns(st.turns, ids).filter((tp) => turnHasChanges(tp) && !undone.has(tp.id)).at(-1);
    if (!turn) {
      notify(ctx, t("undo.nothing"));
      return;
    }
    const hasGit = st.settings.gitActions && turn.projects.some(projectTurnHasGitChanges);
    const L = undoLabels();
    const options = [L.filesConv, L.conv, L.files];
    if (hasGit) options.push(L.filesConvGit);
    let mode: UndoMode;
    if (!hasUI(ctx)) {
      mode = flags.convOnly ? "conv" : flags.filesOnly ? "files" : hasGit && flags.git ? "files+conv+git" : "files+conv";
    } else {
      const choice = await selectChoice(ctx, t("undo.title", { seq: turn.seq, prompt: truncateText(turn.prompt, 50), desc: describeTurn(turn) }), [...options, L.cancel]);
      if (!choice || choice === L.cancel) return;
      mode = choice === L.conv ? "conv" : choice === L.files ? "files" : choice === L.filesConvGit ? "files+conv+git" : "files+conv";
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
      if (rescue) notify(ctx, t("undo.rescue", { dir: rescue.dir, n: rescue.files }));
      // 暂存区的预检要在任何 git 动作之前做（指纹会随我们的 checkout/reset 变化），执行放在文件恢复之后
      const indexPlans: Array<{ project: Project; plan: GitActionPlan }> = [];
      for (const pt of turn.projects) {
        const project = projectByRel(st.scope, pt.project);
        if (!project) continue;
        const plan = await planRestoreIndex(deps, project, pt);
        if (!plan.applicable) continue;
        if (!plan.ok) this.warn(ctx, t("undo.skipIndex", { msg: plan.message }));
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
            this.warn(ctx, t("undo.skipAction", { title: actionTitle(plan.kind), msg: plan.message }));
            continue;
          }
          const warn = plan.warning ? t("undo.confirmWarn", { warning: plan.warning }) : "";
          if (!(await confirmAction(ctx, actionTitle(plan.kind), t("undo.confirm", { msg: plan.message, cmd: plan.cmd, warn })))) continue;
          if (plan.warning && !(await confirmAction(ctx, t("undo.confirmAgain"), plan.warning))) continue;
          const r = await plan.run();
          notify(ctx, `${actionTitle(r.kind)}：${r.message}`, r.status === "done" ? "info" : "warning");
          if (r.status === "failed") failed = true;
          if (failed) break;
        }
        if (failed) break;
      }
      st.pendingIndexPlans = failed ? [] : indexPlans;
    }

    if (mode.includes("files")) {
      const summary = await applySteps(steps, st.scope, st.store);
      notify(ctx, t("undo.filesRestored", { summary: describeSummary(summary) }));
    }

    if (mode === "files+conv+git" && st.pendingIndexPlans) {
      for (const { plan } of st.pendingIndexPlans) {
        if (autoYes || (await confirmAction(ctx, actionTitle(plan.kind), t("undo.confirm", { msg: plan.message, cmd: plan.cmd, warn: "" })))) {
          const r = await plan.run();
          notify(ctx, t("undo.indexResult", { msg: r.message }), r.status === "done" ? "info" : "warning");
        }
      }
      st.pendingIndexPlans = null;
    }

    if (mode.includes("conv")) {
      st.nav = { skipFiles: true };
      try {
        await ctx.navigateTree(turn.beforeLeafId, { summarize: false });
      } catch (error) {
        this.warn(ctx, t("undo.convFailed", { msg: (error as Error).message }));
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
      if (pt.commitsCreated > 0 && pt.headBefore.sha) hints.push(t("undo.hintResetSoft", { where, sha: pt.headBefore.sha.slice(0, 12) }));
      if (pt.headMoved && pt.headBefore.sha) hints.push(t("undo.hintCheckout", { where, ref: pt.headBefore.ref !== "HEAD" && pt.headBefore.ref ? pt.headBefore.ref : pt.headBefore.sha.slice(0, 12) }));
      if (pt.stagingChanged) hints.push(t("undo.hintReset", { where }));
    }
    if (hints.length) notify(ctx, t("undo.gitHints", { mode, hints: hints.join("\n  ") }));
  }

  private cmdRedo = async (_args: string, ctx: PiCtx): Promise<void> => {
    await ctx.waitForIdle();
    const st = this.state(ctx);
    await this.settlePending();
    if (!st.ready || !st.store) return;
    if (!st.enabled) {
      notify(ctx, t("common.disabled"), "warning");
      return;
    }
    const item = st.redo.at(-1);
    if (!item) {
      notify(ctx, t("redo.nothing"));
      return;
    }
    const turn = st.turns.find((tp) => tp.id === item.turnId);
    if (!turn) {
      st.redo.pop();
      await this.persistRedo(st);
      notify(ctx, t("redo.turnMissing"), "warning");
      return;
    }
    const steps = stepsForTurn(turn, "redo", st.scope!);
    if (item.mode.includes("files")) {
      const conflicts = await checkSteps(steps, st.scope!);
      if (conflicts.length) {
        notify(ctx, t("redo.conflicts", { conflicts: describeConflicts(conflicts) }), "warning");
        return;
      }
      const summary = await applySteps(steps, st.scope!, st.store);
      notify(ctx, t("redo.files", { summary: describeSummary(summary) }));
    }
    if (item.mode.includes("conv")) {
      st.nav = { skipFiles: true };
      try {
        await ctx.navigateTree(turn.finalLeafId, { summarize: false });
      } catch (error) {
        this.warn(ctx, t("redo.convFailed", { msg: (error as Error).message }));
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
      notify(ctx, this.unavailableMessage(st), "warning");
      return;
    }
    const raw = args.trim();
    const n = raw === "" ? 1 : parseInt(raw, 10);
    if (!Number.isInteger(n) || n < 1) {
      notify(ctx, t("diff.usage"), "warning");
      return;
    }
    const ids = branchIds(ctx.sessionManager.getBranch());
    const turns = appliedTurns(st.turns, ids).filter((tp) => tp.projects.some((p) => p.files.length > 0));
    const turn = turns[turns.length - n];
    if (!turn) {
      notify(ctx, turns.length === 0 ? t("diff.none") : t("diff.only", { n: turns.length }));
      return;
    }
    const diff = await summarizeTurn(st.store, st.git, turn);
    const header = t("diff.title", { seq: turn.seq, prompt: truncateText(turn.prompt, 60) });
    notify(ctx, [header, ...diff.files.map((e, i) => fileLabel(e, i))].join("\n"));
    if (!hasUI(ctx)) return;
    const L = undoLabels();
    const choice = await selectChoice(ctx, header, [...diff.files.map((_, i) => fileLabel(diff.files[i], i)), L.back]);
    if (!choice || choice === L.back) return;
    const entry = diff.files.find((_, i) => fileLabel(diff.files[i], i) === choice);
    if (!entry) return;
    const lines = await renderFilePatch(st.store, st.git, entry);
    await showPatch(ctx, header, entry.project === "." ? entry.file.path : `${entry.project}/${entry.file.path}`, lines);
  };

  private cmdWorkspaceHistory = async (args: string, ctx: PiCtx): Promise<void> => {
    const st = this.state(ctx);
    if (!st.ready || !st.storage) {
      notify(ctx, t("status.unavailable", { reason: st.reason ?? t("common.notInitialized") }), "warning");
      return;
    }
    const parts = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const sub = parts[0] ?? "";
    if (sub === "on" || sub === "off") {
      const enabled = sub === "on";
      await setEnabledFlag(st.storage, enabled);
      st.enabled = enabled;
      this.updateStatus(ctx);
      notify(ctx, enabled ? t("status.enabled") : t("status.disabledMsg"));
      return;
    }
    if (sub === "lang" || sub === "language") {
      const value = parts[1];
      if (!isLang(value)) {
        notify(ctx, t("status.usage"), "warning");
        return;
      }
      await setLanguageFlag(st.storage, value);
      setLang(value);
      this.updateStatus(ctx);
      notify(ctx, t("status.languageSet", { lang: langName(value) }));
      return;
    }
    if (sub !== "" && sub !== "status") {
      notify(ctx, t("status.usage"), "warning");
      return;
    }
    const ids = branchIds(ctx.sessionManager.getBranch());
    const turns = appliedTurns(st.turns, ids);
    const last = turns.filter(turnHasChanges).at(-1);
    const lines = [
      t("status.line1", { state: st.enabled ? t("status.on") : t("status.off"), gitActions: st.settings.gitActions ? "" : t("status.gitActionsOff") }),
      st.scope
        ? st.scope.kind === "none"
          ? t("status.scopeNone")
          : t("status.scope", { kind: st.scope.kind === "repo" ? t("scope.repoKind") : t("scope.gitKind"), root: st.scope.workspaceRoot, n: st.scope.projects.length, list: st.scope.projects.map((p) => p.rel).join(", ") })
        : t("status.scopeNone"),
      t("status.storage", { dir: st.storage.stateDir }),
      t("status.language", { lang: langName(getLang()) }),
      t("status.branch", {
        n: turns.length,
        last: last ? t("status.last", { n: last.projects.reduce((acc, p) => acc + p.files.length, 0), git: last.projects.some(projectTurnHasGitChanges) ? t("status.lastGit") : "" }) : "",
      }),
    ];
    if (st.scope?.skipped.length) lines.push(t("status.skipped", { list: st.scope.skipped.join(", ") }));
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
      description: t("cmd.undo"),
      handler: this.cmdUndo,
      getArgumentCompletions: (prefix) => ["--files-only", "--conv-only", "--git"].filter((f) => f.startsWith(prefix)).map((value) => ({ value })),
    });
    this.pi.registerCommand("redo", {
      description: t("cmd.redo"),
      handler: this.cmdRedo,
    });
    this.pi.registerCommand("diff", {
      description: t("cmd.diff"),
      handler: this.cmdDiff,
    });
    this.pi.registerCommand("workspace-history", {
      description: t("cmd.workspaceHistory"),
      handler: this.cmdWorkspaceHistory,
      getArgumentCompletions: (prefix) => ["on", "off", "status", "lang zh", "lang en", "language zh", "language en"].filter((f) => f.startsWith(prefix)).map((value) => ({ value })),
    });
  }
}

function langName(lang: string): string {
  return t(lang === "en" ? "status.langName.en" : "status.langName.zh");
}

function parseFlags(args: string): { filesOnly: boolean; convOnly: boolean; git: boolean } {
  const toks = args.split(/\s+/);
  return { filesOnly: toks.includes("--files-only"), convOnly: toks.includes("--conv-only"), git: toks.includes("--git") };
}

export function createExtension(pi: PiLike, configDirName: string): Runtime {
  const rt = new Runtime(pi, configDirName);
  rt.register();
  return rt;
}
