import type { AgentSettledEvent, BeforeAgentStartEvent, ExtensionAPI, ExtensionCommandContext, ExtensionContext, SessionBeforeTreeEvent, SessionShutdownEvent, SessionStartEvent, SessionTreeEvent, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { Capture } from "./capture.ts";
import { DEFAULT_SETTINGS, isFeatureEnabled, resolveLanguage, resolveStorage, setEnabledFlag, setLanguageFlag } from "./config.ts";
import { fileLabel, renderFilePatch, summarizeTurn } from "./diff.ts";
import { GitRunner } from "./git.ts";
import { planCheckoutBefore, planRestoreIndex, planUndoCommit, rescueSnapshot, type ActionDeps, type GitActionPlan } from "./git-actions.ts";
import { configureLog, log } from "./logging.ts";
import { getLang, isLang, setLang, t } from "./i18n.ts";
import { appliedTurns, applyPreTurnDirtySteps, applySteps, branchIds, buildPlan, checkSteps, describeConflicts, describeSummary, planHasFiles, preTurnDirtySteps, projectByRel, recoverJournal, stepsForTurn, summarizeFileChanges } from "./restore.ts";
import { Store } from "./store.ts";
import { projectTurnHasGitChanges, turnHasChanges, type PlanStep, type Project, type ProjectTurn, type RedoItem, type Scope, type Settings, type Storage, type TurnRecord, type UndoMode } from "./types.ts";
import { nowIso, sha256, truncateText } from "./util.ts";
import { confirmAction, hasUI, notify, selectChoice, setStatus, showPatch, undoLabels } from "./ui.ts";
import { resolveScope } from "./workspace.ts";

export const ANCHOR_TURN = "wsfp:turn";
export const ANCHOR_REDO = "wsfp:redo";

export type SessionEntry = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>[number];
export type PiCtx = ExtensionCommandContext;
export type PiLike = ExtensionAPI;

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
  generation: number;
  turns: TurnRecord[];
  seq: number;
  redo: RedoItem[];
  nav: { skipFiles: boolean; steps?: PlanStep[] } | null;
}

function anchorOf(turn: TurnRecord): Record<string, unknown> {
  return {
    id: turn.id,
    seq: turn.seq,
    userEntryId: turn.userEntryId,
    beforeLeafId: turn.beforeLeafId,
    finalLeafId: turn.finalLeafId,
    prompt: turn.prompt,
    canUndoConversation: turn.canUndoConversation !== false,
    files: turn.projects.reduce((n, p) => n + p.files.length, 0),
    headMoved: turn.projects.some((p) => p.headMoved),
    commitsCreated: turn.projects.reduce((n, p) => n + p.commitsCreated, 0),
    createdCommitShas: turn.projects.flatMap((p) => p.createdCommitShas ?? []),
    stagingChanged: turn.projects.some((p) => p.stagingChanged),
  };
}

function parseRedo(data: unknown): RedoItem[] {
  if (!Array.isArray(data)) return [];
  return data.filter((x): x is RedoItem => Boolean(x && typeof x === "object" && typeof (x as RedoItem).turnId === "string" && typeof (x as RedoItem).mode === "string"));
}

function describeTurn(turn: TurnRecord): string {
  const lines: string[] = [];
  for (const pt of turn.projects) {
    const where = pt.project === "." ? "" : `${pt.project}/`;
    lines.push(`${where}${pt.files.length > 0 ? summarizeFileChanges(pt.files) : t("changes.none")}`);
    if (pt.unavailablePaths.length) lines.push(`  ${t("turn.unavailable", { n: pt.unavailablePaths.length })}`);
    if (pt.headMoved) lines.push(`  ${t("turn.head", { a: headLabel(pt.headBefore), b: headLabel(pt.headAfter) })}`);
    if (pt.commitsCreated > 0) {
      const commits = pt.createdCommitShas?.length
        ? `${pt.createdCommitShas.map((s) => s.slice(0, 7)).join(", ")}（${pt.commitsCreated}）`
        : String(pt.commitsCreated);
      lines.push(`  ${t("turn.commits", { n: commits, pushed: pt.commitsPushed ? t("turn.pushed") : "" })}`);
    }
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
  private readonly pi: ExtensionAPI;
  private readonly configDirName: string;

  constructor(pi: ExtensionAPI, configDirName: string) {
    this.pi = pi;
    this.configDirName = configDirName;
  }

  private state(ctx: ExtensionContext): SessionState {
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
        generation: 0,
        turns: [],
        seq: 0,
        redo: [],
        nav: null,
      };
      this.states.set(sessionId, st);
    }
    return st;
  }

  private warn(ctx: ExtensionContext, message: string): void {
    notify(ctx, message, "warning");
    void log(`warn: ${message}`);
  }

  private updateStatus(ctx: ExtensionContext): void {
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

  async whenSettled(_ctx: ExtensionContext): Promise<void> {
    await this.settlePending();
  }

  private async settlePending(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  private track(promise: Promise<void>): Promise<void> {
    this.inFlight.add(promise);
    void promise.finally(() => this.inFlight.delete(promise));
    return promise;
  }

  private async initSession(ctx: ExtensionContext): Promise<void> {
    const st = this.state(ctx);
    try {
      const git = new GitRunner(DEFAULT_SETTINGS.gitTimeoutMs, DEFAULT_SETTINGS.maxConcurrency);
      const scope = await resolveScope(ctx.cwd, git);
      const storage = await resolveStorage(scope.workspaceRoot, this.configDirName, { trusted: ctx.isProjectTrusted() });
      git.configure(storage.settings.gitTimeoutMs, storage.settings.maxConcurrency);
      st.git = git;
      st.scope = scope;
      st.storage = storage;
      st.settings = storage.settings;
      configureLog(storage.stateDir, storage.settings.log);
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
      for (const turn of st.turns) if (turn.canUndoConversation === undefined) turn.canUndoConversation = true;
      st.seq = st.turns.reduce((n, tp) => Math.max(n, tp.seq), 0);
      const known = new Set(st.turns.map((tp) => tp.id));
      for (const e of ctx.sessionManager.getEntries()) {
        if (e.type !== "custom") continue;
        if (e.customType === ANCHOR_REDO) st.redo = parseRedo(e.data);
        if (e.customType === ANCHOR_TURN && e.data && typeof e.data === "object") {
          const d = e.data as Partial<TurnRecord>;
          if (typeof d.id === "string" && !known.has(d.id)) {
            st.turns.push({ ...(d as TurnRecord), sessionId: st.sessionId, projects: [], settledAt: "", startedAt: "", canUndoConversation: d.canUndoConversation !== false });
            st.seq = Math.max(st.seq, d.seq ?? 0);
          }
        }
      }
      if (await store.readJournal()) this.warn(ctx, t("recover.pending"));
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

  private finishTurn(ctx: ExtensionContext, finalLeafId: string): Promise<void> {
    const st = this.state(ctx);
    if (!st.capture || !st.store || !st.capture.active) return Promise.resolve();
    const generation = st.generation;
    return this.track((async () => {
      try {
        const turn = await st.capture!.settle({ seq: ++st.seq, sessionId: st.sessionId, finalLeafId, generation });
        if (!turn || generation !== st.generation || !st.enabled) {
          this.updateStatus(ctx);
          return;
        }
        st.turns.push(turn);
        await st.store!.appendTurn(turn);
        this.pi.appendEntry(ANCHOR_TURN, anchorOf(turn));
        this.updateStatus(ctx);
        await log(`turn recorded seq=${turn.seq} files=${turn.projects.reduce((n, pp) => n + pp.files.length, 0)}`);
      } catch (error) {
        this.warn(ctx, t("settle.failed", { msg: (error as Error).message }));
      }
    })());
  }

  onSessionStart = async (_event: SessionStartEvent, ctx: ExtensionContext): Promise<void> => {
    await this.initSession(ctx);
  };

  onSessionShutdown = async (_event: SessionShutdownEvent, ctx: ExtensionContext): Promise<void> => {
    const st = this.state(ctx);
    if (st.capture?.active && st.enabled) await this.finishTurn(ctx, ctx.sessionManager.getLeafId() ?? "");
    await this.settlePending();
  };

  onBeforeAgentStart = async (event: BeforeAgentStartEvent, ctx: ExtensionContext): Promise<void> => {
    const st = this.state(ctx);
    if (!st.ready || !st.enabled || !st.capture) return;
    await this.settlePending();
    if (st.capture.active) {
      st.capture.cancel();
      this.warn(ctx, t("capture.overlap"));
    }
    const branch = ctx.sessionManager.getBranch();
    if (event.messageType === "custom") {
      const leaf = branch.at(-1);
      st.capture.beginBefore({
        prompt: typeof event.message.content === "string" ? event.message.content : "custom message",
        userEntryId: leaf?.id ?? "",
        beforeLeafId: leaf?.parentId ?? "",
        startedAt: nowIso(),
        canUndoConversation: false,
        generation: st.generation,
      });
      return;
    }
    const user = branch.findLast((entry) => entry.type === "message" && entry.message.role === "user");
    if (!user) return;
    st.capture.beginBefore({
      prompt: event.prompt,
      userEntryId: user.id,
      beforeLeafId: user.parentId ?? "",
      startedAt: nowIso(),
      canUndoConversation: true,
      generation: st.generation,
    });
  };

  onToolCall = async (_event: ToolCallEvent, ctx: ExtensionContext): Promise<void> => {
    const st = this.state(ctx);
    if (st.capture?.active) await st.capture.waitBefore();
  };

  onAgentSettled = (_event: AgentSettledEvent, ctx: ExtensionContext): Promise<void> | undefined => {
    const st = this.state(ctx);
    if (!st.ready || !st.capture?.active || !st.enabled) return undefined;
    return this.finishTurn(ctx, ctx.sessionManager.getLeafId() ?? "");
  };

  onSessionBeforeTree = async (event: SessionBeforeTreeEvent, ctx: ExtensionContext): Promise<{ cancel: true } | undefined> => {
    const st = this.state(ctx);
    if (!st.ready || !st.enabled || !st.scope || st.nav) return undefined;
    await this.settlePending();
    const targetId = event.preparation.targetId;
    if (!targetId) return undefined;
    const oldLeafId = event.preparation.oldLeafId ?? ctx.sessionManager.getLeafId() ?? "";
    const fromIds = branchIds(ctx.sessionManager.getBranch(oldLeafId));
    const toIds = branchIds(ctx.sessionManager.getBranch(targetId));
    const steps = buildPlan(st.turns, fromIds, toIds, st.scope);
    if (!planHasFiles(steps)) return undefined;
    const gitRounds = new Set(steps.filter((s) => st.turns.find((tp) => tp.id === s.turnId)?.projects.some(projectTurnHasGitChanges)).map((s) => s.seq)).size;
    const title = t("tree.title", { note: gitRounds ? t("tree.titleNote", { n: gitRounds }) : "" });
    if (ctx.mode !== "tui") {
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

  onSessionTree = async (_event: SessionTreeEvent, ctx: ExtensionContext): Promise<void> => {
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

  private unavailableMessage(st: SessionState): string {
    return t("common.unavailable", { reason: st.reason ?? t("common.notInitialized") });
  }

  private async prepareAndRunGitActions(st: SessionState, ctx: ExtensionCommandContext, turn: TurnRecord, steps: PlanStep[]): Promise<{ ok: boolean; indexPlans: Array<{ project: Project; plan: GitActionPlan }>; indexFps: Map<string, string> }> {
    const deps: ActionDeps = { git: st.git!, store: st.store! };
    const uf = st.settings.untrackedFiles;
    const actions: Array<{ project: Project; plan: GitActionPlan }> = [];
    const indexPlans: Array<{ project: Project; plan: GitActionPlan }> = [];
    for (const pt of turn.projects) {
      const project = projectByRel(st.scope!, pt.project);
      if (!project) return { ok: false, indexPlans: [], indexFps: new Map() };
      const step = steps.find((s) => s.project.rel === pt.project);
      const candidates = [planUndoCommit(deps, project, pt), await planCheckoutBefore(deps, project, pt, step, uf)];
      for (const plan of candidates) {
        if (!plan.applicable) continue;
        if (!plan.ok) {
          this.warn(ctx, t("undo.skipAction", { title: actionTitle(plan.kind), msg: plan.message }));
          return { ok: false, indexPlans: [], indexFps: new Map() };
        }
        actions.push({ project, plan });
      }
      const indexPlan = await planRestoreIndex(deps, project, pt);
      if (indexPlan.applicable) {
        if (!indexPlan.ok) {
          this.warn(ctx, t("undo.skipIndex", { msg: indexPlan.message }));
          return { ok: false, indexPlans: [], indexFps: new Map() };
        }
        indexPlans.push({ project, plan: indexPlan });
      }
    }

    for (const { plan } of [...actions, ...indexPlans]) {
      const warn = plan.warning ? t("undo.confirmWarn", { warning: plan.warning }) : "";
      if (!(await confirmAction(ctx, actionTitle(plan.kind), t("undo.confirm", { msg: plan.message, cmd: plan.cmd, warn })))) return { ok: false, indexPlans: [], indexFps: new Map() };
      if (plan.warning && !(await confirmAction(ctx, t("undo.confirmAgain"), plan.warning))) return { ok: false, indexPlans: [], indexFps: new Map() };
    }

    const rescue = await rescueSnapshot(deps, st.scope!.projects, uf);
    if (rescue) notify(ctx, t("undo.rescue", { dir: rescue.dir, n: rescue.files }));
    // 确认和救援期间用户可能重新暂存；首个写动作前必须仍等于轮末指纹。
    for (const pt of turn.projects) {
      const project = projectByRel(st.scope!, pt.project)!;
      if (indexPlans.some((x) => x.project.rel === pt.project) && sha256(await st.git!.indexRaw(project.root)) !== pt.indexAfterFp) {
        this.warn(ctx, t("git.indexChangedSince"));
        return { ok: false, indexPlans: [], indexFps: new Map() };
      }
    }
    for (const { plan } of actions) {
      const result = await plan.run();
      notify(ctx, `${actionTitle(result.kind)}：${result.message}`, result.status === "done" ? "info" : "warning");
      if (result.status !== "done") {
        this.warn(ctx, t("undo.gitFailed"));
        return { ok: false, indexPlans: [], indexFps: new Map() };
      }
    }
    const indexFps = new Map<string, string>();
    for (const { project } of indexPlans) indexFps.set(project.rel, sha256(await st.git!.indexRaw(project.root)));
    return { ok: true, indexPlans, indexFps };
  }

  private cmdUndo = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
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
    const canConv = turn.canUndoConversation !== false;
    const hasGit = canConv && st.settings.gitActions && turn.projects.some(projectTurnHasGitChanges);
    const L = undoLabels();
    const options = canConv ? [L.filesConv, L.conv, L.files] : [L.files];
    if (hasGit) options.push(L.filesConvGit);
    let mode: UndoMode;
    if (ctx.mode !== "tui") {
      mode = !canConv || flags.filesOnly ? "files" : flags.convOnly ? "conv" : hasGit && flags.git ? "files+conv+git" : "files+conv";
    } else {
      const choice = await selectChoice(ctx, t("undo.title", { seq: turn.seq, prompt: truncateText(turn.prompt, 50), desc: describeTurn(turn) }), [...options, L.cancel]);
      if (!choice || choice === L.cancel) return;
      mode = choice === L.conv ? "conv" : choice === L.files ? "files" : choice === L.filesConvGit ? "files+conv+git" : "files+conv";
    }

    const steps = stepsForTurn(turn, "undo", st.scope);
    const protectedSteps = mode === "files+conv+git" ? preTurnDirtySteps(turn, st.scope) : [];
    if (mode.includes("files")) {
      const conflicts = await checkSteps([...steps, ...protectedSteps], st.scope);
      if (conflicts.length) {
        notify(ctx, describeConflicts(conflicts), "warning");
        return;
      }
    }

    let indexPlans: Array<{ project: Project; plan: GitActionPlan }> = [];
    let indexFps = new Map<string, string>();
    if (mode === "files+conv+git") {
      const prepared = await this.prepareAndRunGitActions(st, ctx, turn, steps);
      if (!prepared.ok) return;
      indexPlans = prepared.indexPlans;
      indexFps = prepared.indexFps;
    }

    if (mode.includes("files")) {
      try {
        const summary = await applySteps(steps, st.scope, st.store, { allowAlreadyWritten: mode === "files+conv+git" });
        notify(ctx, t("undo.filesRestored", { summary: describeSummary(summary) }));
      } catch (error) {
        this.warn(ctx, t("recover.failed", { msg: (error as Error).message }));
        return;
      }
    }

    if (mode === "files+conv+git" && protectedSteps.length > 0) {
      try {
        await applyPreTurnDirtySteps(protectedSteps, st.scope, st.store);
      } catch (error) {
        this.warn(ctx, t("recover.failed", { msg: (error as Error).message }));
        return;
      }
    }

    if (mode === "files+conv+git") {
      for (const { project, plan } of indexPlans) {
        const result = await plan.run(indexFps.get(project.rel));
        notify(ctx, t("undo.indexResult", { msg: result.message }), result.status === "done" ? "info" : "warning");
        if (result.status !== "done") {
          this.warn(ctx, t("undo.gitFailed"));
          return;
        }
      }
    }

    if (mode.includes("conv")) {
      st.nav = { skipFiles: true };
      let navigated = false;
      try {
        const result = await ctx.navigateTree(turn.beforeLeafId, { summarize: false });
        navigated = !result.cancelled;
      } catch (error) {
        this.warn(ctx, t("undo.convFailed", { msg: (error as Error).message }));
      } finally {
        st.nav = null;
      }
      if (!navigated) {
        if (mode.includes("files")) {
          st.redo.push({ turnId: turn.id, mode: "files" });
          await this.persistRedo(st);
        }
        this.warn(ctx, t("undo.partialFiles"));
        this.updateStatus(ctx);
        return;
      }
      ctx.ui.setEditorText(turn.prompt);
    }

    st.redo.push({ turnId: turn.id, mode });
    await this.persistRedo(st);
    this.updateStatus(ctx);
    if (mode !== "files+conv+git") this.suggestGitCommands(ctx, turn, mode);
  };

  private suggestGitCommands(ctx: ExtensionCommandContext, turn: TurnRecord, mode: UndoMode): void {
    const hints: string[] = [];
    for (const pt of turn.projects) {
      const where = pt.project === "." ? "" : `${pt.project}/`;
      const resetTarget = pt.resetTarget ?? pt.headBefore.sha;
      if (pt.commitsCreated > 0 && resetTarget) hints.push(t("undo.hintResetSoft", { where, sha: resetTarget.slice(0, 12) }));
      if (pt.headMoved && pt.headBefore.sha) hints.push(t("undo.hintCheckout", { where, ref: pt.headBefore.ref !== "HEAD" && pt.headBefore.ref ? pt.headBefore.ref : pt.headBefore.sha.slice(0, 12) }));
      if (pt.stagingChanged) hints.push(t("undo.hintReset", { where }));
    }
    if (hints.length) notify(ctx, t("undo.gitHints", { mode, hints: hints.join("\n  ") }));
  }

  private cmdRedo = async (_args: string, ctx: ExtensionCommandContext): Promise<void> => {
    await ctx.waitForIdle();
    const st = this.state(ctx);
    await this.settlePending();
    if (!st.ready || !st.store || !st.scope) return;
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
    if (item.mode.includes("files")) {
      const steps = stepsForTurn(turn, "redo", st.scope);
      const conflicts = await checkSteps(steps, st.scope);
      if (conflicts.length) {
        notify(ctx, t("redo.conflicts", { conflicts: describeConflicts(conflicts) }), "warning");
        return;
      }
      try {
        const summary = await applySteps(steps, st.scope, st.store);
        notify(ctx, t("redo.files", { summary: describeSummary(summary) }));
      } catch (error) {
        this.warn(ctx, t("recover.failed", { msg: (error as Error).message }));
        return;
      }
    }
    if (item.mode.includes("conv")) {
      st.nav = { skipFiles: true };
      let navigated = false;
      try {
        const result = await ctx.navigateTree(turn.finalLeafId, { summarize: false });
        navigated = !result.cancelled;
      } catch (error) {
        this.warn(ctx, t("redo.convFailed", { msg: (error as Error).message }));
      } finally {
        st.nav = null;
      }
      if (!navigated) {
        if (item.mode.includes("files")) {
          item.mode = "conv";
          await this.persistRedo(st);
        }
        return;
      }
    }
    st.redo.pop();
    await this.persistRedo(st);
    this.updateStatus(ctx);
  };

  private cmdDiff = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    await ctx.waitForIdle();
    const st = this.state(ctx);
    await this.settlePending();
    if (!st.ready || !st.store || !st.git) {
      notify(ctx, this.unavailableMessage(st), "warning");
      return;
    }
    const raw = args.trim();
    const n = raw === "" ? 1 : Number(raw);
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
    if (ctx.mode === "tui") await showPatch(ctx, header, entry.project === "." ? entry.file.path : `${entry.project}/${entry.file.path}`, lines);
    else notify(ctx, lines.join("\n"));
  };

  private cmdRecover = async (ctx: ExtensionCommandContext): Promise<void> => {
    await ctx.waitForIdle();
    const st = this.state(ctx);
    await this.settlePending();
    if (!st.ready || !st.store || !st.scope || !st.enabled) {
      notify(ctx, this.unavailableMessage(st), "warning");
      return;
    }
    try {
      const summary = await recoverJournal(st.store, st.scope);
      notify(ctx, summary ? t("recover.done", { summary: describeSummary(summary) }) : t("recover.none"));
    } catch (error) {
      this.warn(ctx, t("recover.failed", { msg: (error as Error).message }));
    }
  };

  private cmdWorkspaceHistory = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    const st = this.state(ctx);
    if (!st.ready || !st.storage) {
      notify(ctx, t("status.unavailable", { reason: st.reason ?? t("common.notInitialized") }), "warning");
      return;
    }
    const parts = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const sub = parts[0] ?? "";
    if (sub === "recover") {
      await this.cmdRecover(ctx);
      return;
    }
    if (sub === "on" || sub === "off") {
      st.enabled = sub === "on";
      st.generation++;
      if (!st.enabled) st.capture?.cancel();
      await setEnabledFlag(st.storage, st.enabled);
      await this.settlePending();
      this.updateStatus(ctx);
      notify(ctx, st.enabled ? t("status.enabled") : t("status.disabledMsg"));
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
        ? st.scope.kind === "none" ? t("status.scopeNone") : t("status.scope", { kind: st.scope.kind === "repo" ? t("scope.repoKind") : t("scope.gitKind"), root: st.scope.workspaceRoot, n: st.scope.projects.length, list: st.scope.projects.map((p) => p.rel).join(", ") })
        : t("status.scopeNone"),
      t("status.storage", { dir: st.storage.stateDir }),
      t("status.language", { lang: langName(getLang()) }),
      t("status.branch", { n: turns.length, last: last ? t("status.last", { n: last.projects.reduce((acc, p) => acc + p.files.length, 0), git: last.projects.some(projectTurnHasGitChanges) ? t("status.lastGit") : "" }) : "" }),
    ];
    if (st.scope?.skipped.length) lines.push(t("status.skipped", { list: st.scope.skipped.join(", ") }));
    notify(ctx, lines.join("\n"));
  };

  register(): void {
    this.pi.on("session_start", this.onSessionStart);
    this.pi.on("session_shutdown", this.onSessionShutdown);
    this.pi.on("before_agent_start", this.onBeforeAgentStart);
    this.pi.on("tool_call", this.onToolCall);
    this.pi.on("agent_settled", this.onAgentSettled);
    this.pi.on("session_before_tree", this.onSessionBeforeTree);
    this.pi.on("session_tree", this.onSessionTree);

    this.pi.registerCommand("undo", {
      description: t("cmd.undo"),
      handler: this.cmdUndo,
      getArgumentCompletions: (prefix) => ["--files-only", "--conv-only", "--git"].filter((f) => f.startsWith(prefix)).map((value) => ({ value, label: value })),
    });
    this.pi.registerCommand("redo", { description: t("cmd.redo"), handler: this.cmdRedo });
    this.pi.registerCommand("diff", { description: t("cmd.diff"), handler: this.cmdDiff });
    this.pi.registerCommand("workspace-history", {
      description: t("cmd.workspaceHistory"),
      handler: this.cmdWorkspaceHistory,
      getArgumentCompletions: (prefix) => ["on", "off", "status", "recover", "lang zh", "lang en", "language zh", "language en"].filter((f) => f.startsWith(prefix)).map((value) => ({ value, label: value })),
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

export function createExtension(pi: ExtensionAPI, configDirName: string): Runtime {
  const rt = new Runtime(pi, configDirName);
  rt.register();
  return rt;
}
