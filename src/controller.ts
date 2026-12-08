import type { AgentSettledEvent, BeforeAgentStartEvent, ExtensionAPI, ExtensionCommandContext, ExtensionContext, SessionBeforeTreeEvent, SessionShutdownEvent, SessionStartEvent, SessionTreeEvent, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { Capture } from "./capture.ts";
import { DEFAULT_SETTINGS, applyModeFlag, isFeatureEnabled, readEnabledFlag, readLanguageFlag, readModeFlag, resolveLanguage, resolveStorage, setEnabledFlag, setLanguageFlag, setModeFlag } from "./config.ts";
import { fileLabel, renderFilePatch, summarizeTurn } from "./diff.ts";
import { GitRunner } from "./git.ts";
import { assertNoPendingGitIntent, withGitCompound, planCheckoutBefore, planRestoreIndex, planUndoCommit, rescueSnapshot, type ActionDeps, type GitActionPlan } from "./git-actions.ts";
import { configureLog, log } from "./logging.ts";
import { canonicalLang, getLang, setLang, t, type Lang } from "./i18n.ts";
import { openSettings, type SettingsModel, type SettingsView } from "./settings-ui.ts";
import { appliedTurns, applyPreTurnDirtySteps, applySteps, branchIds, buildPlan, checkSteps, describeConflicts, describeSummary, planHasFiles, preflightSteps, preTurnDirtySteps, previewSteps, projectByRel, recoverJournal, stepsForTurn, summarizeFileChanges } from "./restore.ts";
import { Store } from "./store.ts";
import { ROOT_FILES_REL, projectTurnHasGitChanges, turnHasChanges, type OperationMode, type PlanStep, type Project, type ProjectTurn, type RedoItem, type Scope, type Settings, type Storage, type TurnRecord, type UndoMode } from "./types.ts";
import { formatBytes, nowIso, truncateText } from "./util.ts";
import { confirmAction, hasUI, notify, selectChoice, setStatus, showPatch, undoLabels } from "./ui.ts";
import { checkProject, checkRootFile, checkScope, configureRootFiles, resolveScope } from "./workspace.ts";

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
  pending: { start: string | null; custom: boolean; bound?: { id: string; parent: string | null }; ambiguous?: boolean } | null;
  nav: { old: string | null; target: string | null; generation: number; signal?: AbortSignal; steps: PlanStep[] } | null;
  ownNav: { old: string | null; targetId: string } | null;
  navEpoch: number;
  mutations: Set<Promise<void>>;
  closing: boolean;
  lastWarning?: string;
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
    anchorVersion: turn.anchorVersion,
    files: turn.projects.reduce((n, p) => n + p.files.length, 0),
    headMoved: turn.projects.some((p) => p.headMoved),
    commitsCreated: turn.projects.reduce((n, p) => n + p.commitsCreated, 0),
    createdCommitShas: turn.projects.flatMap((p) => p.createdCommitShas ?? []),
    stagingChanged: turn.projects.some((p) => p.stagingChanged),
  };
}

function parseRedo(data: unknown): RedoItem[] {
  if (!Array.isArray(data)) return [];
  return data.filter((x): x is RedoItem => Boolean(x && typeof x === "object" && typeof x.turnId === "string" && ["files", "conv", "files+conv", "files+conv+git"].includes(x.mode) && (x.originLeaf === null || typeof x.originLeaf === "string"))).map((x) => ({ ...x }));
}

async function within(job: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([job.then(() => true), new Promise<boolean>((r) => { timer = setTimeout(() => r(false), ms); })]);
  } finally { if (timer) clearTimeout(timer); }
}

function branchAt(ctx: ExtensionContext, leaf: string | null): SessionEntry[] {
  return leaf === null ? [] : ctx.sessionManager.getBranch(leaf);
}

function semanticLeaf(ctx: ExtensionContext): string | null {
  return ctx.sessionManager.getBranch().findLast((e) => e.type !== "custom" || (e.customType !== ANCHOR_REDO && e.customType !== ANCHOR_TURN))?.id ?? null;
}

function treeTarget(ctx: ExtensionContext, id: string): { leaf: string | null } | null {
  const e = ctx.sessionManager.getEntry(id);
  if (!e) return null;
  return { leaf: e.type === "custom_message" || (e.type === "message" && e.message.role === "user") ? e.parentId : e.id };
}

function describeTurn(turn: TurnRecord): string {
  const lines: string[] = [];
  for (const pt of turn.projects) {
    // Root loose files are shown by their path relative to the workspace root, exactly like /diff and dry-run.
    const where = pt.project === ROOT_FILES_REL || pt.project === "." ? "" : `${pt.project}/`;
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
  private readonly policyOverrides: Partial<Settings>;
  private aliasesRegistered = false;

  constructor(pi: ExtensionAPI, configDirName: string, policyOverrides: Partial<Settings> = {}) {
    this.pi = pi;
    this.configDirName = configDirName;
    this.policyOverrides = policyOverrides;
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
        pending: null,
        nav: null,
        ownNav: null,
        navEpoch: 0,
        mutations: new Set(),
        closing: false,
      };
      this.states.set(sessionId, st);
    }
    return st;
  }

  /** settings.json (test overrides stand in for it), then the mode flag written by /workspace-history settings, which outranks it. */
  private async policy(storage: Storage): Promise<Storage> {
    storage.settings = { ...storage.settings, ...this.policyOverrides };
    await applyModeFlag(storage);
    return storage;
  }

  private warn(ctx: ExtensionContext, message: string): void {
    const st = this.states.get(ctx.sessionManager.getSessionId());
    if (st) st.lastWarning = message;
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
    if (st.settings.mode === "readonly") {
      setStatus(ctx, "⟲ wh:readonly");
      return;
    }
    const ids = branchIds(ctx.sessionManager.getBranch());
    const turns = appliedTurns(st.turns, ids).filter(turnHasChanges);
    const git = turns.at(-1)?.projects.some(projectTurnHasGitChanges) ? " ⚠git" : "";
    setStatus(ctx, turns.length ? `⟲ wh:${turns.length}${git}` : "⟲ wh");
  }

  private async persistRedo(st: SessionState): Promise<void> {
    this.pi.appendEntry(ANCHOR_REDO, st.redo.map((item) => ({ ...item })));
  }

  async whenSettled(_ctx: ExtensionContext): Promise<void> {
    await this.settlePending();
  }

  private async settlePending(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }

  private track(promise: Promise<void>): Promise<void> {
    this.inFlight.add(promise);
    void promise.then(() => this.inFlight.delete(promise), () => this.inFlight.delete(promise));
    return promise;
  }

  private async initSession(ctx: ExtensionContext): Promise<void> {
    const sessionId = ctx.sessionManager.getSessionId();
    if (this.states.get(sessionId)?.closing) this.states.delete(sessionId);
    const st = this.state(ctx);
    try {
      if (!ctx.isProjectTrusted()) throw new Error(t("safe.untrusted"));
      const git = new GitRunner(DEFAULT_SETTINGS.gitTimeoutMs, DEFAULT_SETTINGS.maxConcurrency);
      const scope = await resolveScope(ctx.cwd, git);
      const storage = await resolveStorage(scope.workspaceRoot, this.configDirName, { trusted: ctx.isProjectTrusted() });
      await this.policy(storage);
      git.configure(storage.settings.gitTimeoutMs, storage.settings.maxConcurrency, storage.settings.maxGitOutputBytes);
      await configureRootFiles(scope, ctx.cwd, storage.settings.rootFiles);
      st.git = git;
      st.scope = scope;
      st.storage = storage;
      st.settings = storage.settings;
      configureLog(storage.stateDir, storage.settings.log);
      setLang(await resolveLanguage(storage));
      this.registerAliases(ctx);
      if (scope.kind === "none") {
        st.ready = false;
        st.reason = scope.reason;
        this.updateStatus(ctx);
        return;
      }
      const store = new Store(storage.stateDir, st.sessionId, { workspaceRoot: scope.workspaceRoot, maxStoreBytes: storage.settings.maxStoreBytes, maxStateBytes: storage.settings.maxStateBytes });
      st.store = store;
      await store.openSession();
      st.enabled = await isFeatureEnabled(storage);
      st.capture = new Capture(scope, git, store, storage.settings, (m) => this.warn(ctx, m));
      st.turns = await store.loadTurns();
      for (const turn of st.turns) if (turn.anchorVersion !== 2) turn.canUndoConversation = false;
      const redo = ctx.sessionManager.getBranch().findLast((e) => e.type === "custom" && e.customType === ANCHOR_REDO);
      st.redo = redo?.type === "custom" ? parseRedo(redo.data) : [];
      st.seq = st.turns.reduce((n, tp) => Math.max(n, tp.seq), 0);
      const known = new Set(st.turns.map((tp) => tp.id));
      for (const e of ctx.sessionManager.getEntries()) {
        if (e.type !== "custom") continue;
        if (e.customType === ANCHOR_TURN && e.data && typeof e.data === "object") {
          const d = e.data as Partial<TurnRecord>;
          if (typeof d.id === "string" && !known.has(d.id)) {
            st.turns.push({ ...(d as TurnRecord), sessionId: st.sessionId, projects: [], settledAt: "", startedAt: "", canUndoConversation: d.canUndoConversation !== false });
            st.seq = Math.max(st.seq, d.seq ?? 0);
          }
        }
      }
      if (await store.readJournal()) this.warn(ctx, t("recover.pending"));
      if (st.enabled) await store.cleanupOldSessions(st.settings.retainSessions);
      st.ready = true;
      if (st.settings.mode === "direct") notify(ctx, t("safe.directMode"), "info");
      this.updateStatus(ctx);
      if (scope.skipped.length) this.warn(ctx, t("init.skipped", { list: scope.skipped.join(", ") }));
      void log(`session_start ok scope=${scope.kind} projects=${scope.projects.length} enabled=${st.enabled} lang=${getLang()}`);
    } catch (error) {
      await st.store?.close().catch(() => undefined);
      st.ready = false;
      st.reason = (error as Error).message;
      this.warn(ctx, t("init.failed", { msg: st.reason }));
    }
  }

  private finishTurn(ctx: ExtensionContext, finalLeafId: string): Promise<void> {
    const st = this.state(ctx);
    if (!st.capture || !st.store || !st.capture.active) return Promise.resolve();
    this.bindTrigger(st, ctx);
    const trigger = st.pending;
    st.pending = null;
    const generation = st.generation;
    return this.track((async () => {
      try {
        const turn = await st.capture!.settle({ seq: ++st.seq, sessionId: st.sessionId, finalLeafId, generation });
        if (!turn || generation !== st.generation || !st.enabled) {
          this.updateStatus(ctx);
          return;
        }
        const ids = branchIds(branchAt(ctx, finalLeafId || null));
        if (!trigger?.bound || trigger.ambiguous || !ids.has(trigger.bound.id)) {
          this.warn(ctx, t("safe.unbound"));
          return;
        }
        turn.userEntryId = trigger.bound.id;
        turn.beforeLeafId = trigger.bound.parent ?? ""; // old on-disk field; navigation uses userEntryId, never this sentinel
        turn.canUndoConversation = !trigger.custom && treeTarget(ctx, finalLeafId)?.leaf === finalLeafId;
        turn.anchorVersion = 2;
        await st.store!.appendTurn(turn);
        st.turns.push(turn);
        if (semanticLeaf(ctx) === finalLeafId && st.enabled && st.generation === generation) this.pi.appendEntry(ANCHOR_TURN, anchorOf(turn));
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
    st.closing = true;
    const close = (async () => {
      try {
        if (st.capture?.active && st.enabled) await this.finishTurn(ctx, semanticLeaf(ctx) ?? "");
        await this.settlePending();
        await Promise.allSettled([...st.mutations]);
      } finally {
        ++st.generation;
        st.nav = null; st.ownNav = null; st.pending = null;
        st.capture?.cancel();
        await st.capture?.drain();
        await st.store?.close();
        if (this.states.get(st.sessionId) === st) this.states.delete(st.sessionId);
      }
    })();
    if (!await within(close, 2000)) {
      // A syscall/UI already in progress cannot necessarily be interrupted. Keep
      // its lease until it really stops, without wedging the host's reload.
      st.enabled = false; ++st.generation; st.capture?.cancel();
      this.warn(ctx, t("safe.draining"));
      void close.catch((e) => log(`shutdown cleanup: ${String(e)}`));
    }
  };

  onBeforeAgentStart = async (event: BeforeAgentStartEvent, ctx: ExtensionContext): Promise<void> => {
    const st = this.state(ctx);
    if (!st.ready || !st.enabled || !st.capture || st.closing) return;
    if (st.mutations.size) { this.warn(ctx, t("safe.restoreBusy")); return; }
    ++st.navEpoch;
    if (!await within(this.settlePending(), Math.min(3000, st.settings.turnTimeoutMs))) { this.warn(ctx, t("safe.draining")); return; }
    if (st.capture.active) {
      st.capture.cancel();
      this.warn(ctx, t("capture.overlap"));
    }
    if (!await within(st.capture.drain(), Math.min(2000, st.settings.turnTimeoutMs))) { this.warn(ctx, t("safe.draining")); return; }
    st.nav = null;
    if (st.redo.length) {
      st.redo = [];
      await this.persistRedo(st);
    }
    st.pending = { start: ctx.sessionManager.getLeafId(), custom: event.messageType === "custom" };
    st.capture.beginBefore({
      prompt: event.messageType === "custom" ? (typeof event.message.content === "string" ? event.message.content : "custom message") : event.prompt,
      userEntryId: "", beforeLeafId: "", startedAt: nowIso(), canUndoConversation: false, generation: st.generation,
    });
  };

  private bindTrigger(st: SessionState, ctx: ExtensionContext): void {
    const p = st.pending;
    if (!p || p.ambiguous || p.bound) return;
    const branch = ctx.sessionManager.getBranch();
    const start = p.start === null ? -1 : branch.findIndex((e) => e.id === p.start);
    if (p.start !== null && start < 0) { p.ambiguous = true; return; }
    const candidates = branch.slice(start + 1).filter((e) => p.custom ? e.type === "custom_message" : e.type === "message" && e.message.role === "user");
    if (candidates.length === 1) p.bound = { id: candidates[0].id, parent: candidates[0].parentId };
    else if (candidates.length > 1) p.ambiguous = true;
  }

  onToolCall = async (_event: ToolCallEvent, ctx: ExtensionContext): Promise<void> => {
    const st = this.state(ctx);
    this.bindTrigger(st, ctx);
    if (st.capture?.active) await st.capture.waitBefore();
  };

  onAgentSettled = (_event: AgentSettledEvent, ctx: ExtensionContext): Promise<void> | undefined => {
    const st = this.state(ctx);
    if (!st.ready || !st.capture?.active || !st.enabled) return undefined;
    return this.finishTurn(ctx, semanticLeaf(ctx) ?? "");
  };

  private singleTreeWriter(st: SessionState): boolean {
    if (st.settings.mode !== "direct" || !st.settings.treeRestore) return false;
    try {
      // Command discovery can prove a collision, not absence of other hooks.
      // treeRestore is an explicit operator assertion of exclusive file restoration.
      return !this.pi.getCommands().some((c) => /^(?:undo|redo):\d+$/.test(c.name) || c.name === "undo-cleanup" || /(?:^|[/@])(?:pi-undo-redo|pi-workspace-history)(?:$|[/@])/.test(c.sourceInfo?.path ?? ""));
    } catch { return false; }
  }

  private nativePlan(st: SessionState, ctx: ExtensionContext, from: string | null, to: string | null): PlanStep[] | null {
    const a = branchIds(branchAt(ctx, from)), b = branchIds(branchAt(ctx, to));
    // Do not move files at intermediate tool nodes or across unverified old anchors.
    for (const turn of st.turns.filter(turnHasChanges)) {
      if (a.has(turn.userEntryId) !== a.has(turn.finalLeafId) || b.has(turn.userEntryId) !== b.has(turn.finalLeafId)) return null;
      if (turn.anchorVersion !== 2 && a.has(turn.userEntryId) !== b.has(turn.userEntryId)) return null;
    }
    return buildPlan(st.turns.filter((t) => t.anchorVersion === 2), a, b, st.scope!);
  }

  private async assertWritable(st: SessionState, ctx: ExtensionContext, recover = false): Promise<void> {
    if (!ctx.isProjectTrusted()) throw new Error(t("safe.untrusted"));
    const scope = st.scope!;
    if (scope.skipped.length) throw new Error(t("init.skipped", { list: scope.skipped.join(", ") }));
    await checkScope(scope);
    for (const p of scope.projects) if (p.rel !== ROOT_FILES_REL) await checkProject(scope, p, st.git!);
    const current = await resolveStorage(scope.workspaceRoot, this.configDirName, { trusted: ctx.isProjectTrusted() });
    await this.policy(current);
    if (current.stateDir !== st.store!.stateDir || !await isFeatureEnabled(current) ||
        current.settings.mode !== st.settings.mode || current.settings.treeRestore !== st.settings.treeRestore ||
        current.settings.gitActions !== st.settings.gitActions) throw new Error(t("safe.scopeChanged"));
    if (scope.rootFiles?.length) {
      // A running session must not keep restore authority after a root filename is revoked.
      for (const name of scope.rootFiles) {
        if (!current.settings.rootFiles.includes(name)) throw new Error(t("safe.scopeChanged"));
        await checkRootFile(scope, name);
      }
    }
    await assertNoPendingGitIntent(st.store!);
    if (!recover && await st.store!.readJournal()) throw new Error(t("recover.pending"));
  }

  onSessionBeforeTree = async (event: SessionBeforeTreeEvent, ctx: ExtensionContext): Promise<{ cancel: true } | undefined> => {
    const st = this.state(ctx), serial = ++st.navEpoch;
    st.nav = null; // before/after are not paired when another handler cancels
    if (st.closing || !st.ready || !st.enabled || !st.scope || !this.singleTreeWriter(st)) return;
    const old = event.preparation.oldLeafId, id = event.preparation.targetId;
    if (st.ownNav) return st.ownNav.old === old && st.ownNav.targetId === id ? undefined : { cancel: true };
    await this.settlePending();
    const target = treeTarget(ctx, id);
    if (!target || ctx.sessionManager.getLeafId() !== old || st.capture?.active) return;
    const steps = this.nativePlan(st, ctx, old, target.leaf);
    if (!steps) { this.warn(ctx, t("safe.treeMismatch")); return; }
    if (!planHasFiles(steps)) return;
    const L = undoLabels();
    if (ctx.mode === "tui") {
      const gitRounds = new Set(steps.filter((s) => st.turns.find((tp) => tp.id === s.turnId)?.projects.some(projectTurnHasGitChanges)).map((s) => s.seq)).size;
      const title = t("tree.title", { note: gitRounds ? t("tree.titleNote", { n: gitRounds }) : "" });
      const choice = await selectChoice(ctx, title, [L.filesConv, L.conv, L.cancel]);
      if (!choice || choice === L.cancel) return { cancel: true };
      if (choice !== L.filesConv) return;
    }
    const conflicts = await checkSteps(steps, st.scope);
    if (conflicts.length) {
      this.warn(ctx, t("tree.notFollowed", { conflicts: describeConflicts(conflicts) }));
      if (ctx.mode === "tui" && await selectChoice(ctx, t("tree.conflictQuestion"), [L.conv, L.cancel]) !== L.conv) return { cancel: true };
      return;
    }
    if (serial === st.navEpoch && !event.signal?.aborted) st.nav = { old, target: target.leaf, generation: st.generation, signal: event.signal, steps };
  };

  onSessionTree = async (event: SessionTreeEvent, ctx: ExtensionContext): Promise<void> => {
    const st = this.state(ctx);
    const nav = st.nav;
    st.nav = null;
    if (st.ownNav) return;
    // Any independent branch navigation invalidates redo. Do not append an entry
    // in this event: it would change the very leaf other listeners are processing.
    st.redo = [];
    if (!nav || !st.enabled || !st.store || !st.scope || !this.singleTreeWriter(st)) return;
    const newLeaf = event.newLeafId;
    const matched = newLeaf === nav.target || (event.summaryEntry?.id === newLeaf && event.summaryEntry.parentId === nav.target);
    if (nav.signal?.aborted || nav.generation !== st.generation || nav.old !== event.oldLeafId || !matched || ctx.sessionManager.getLeafId() !== newLeaf) {
      this.warn(ctx, t("safe.treeMismatch")); return;
    }
    const pending = st.store.withWorkspaceWrite(async () => {
        if (st.closing || !st.enabled || nav.generation !== st.generation) throw new Error(t("safe.treeMismatch"));
        await this.assertWritable(st, ctx);
        const steps = this.nativePlan(st, ctx, nav.old, newLeaf);
        if (!steps || ctx.sessionManager.getLeafId() !== newLeaf || JSON.stringify(steps) !== JSON.stringify(nav.steps)) throw new Error(t("safe.treeMismatch"));
        const summary = await applySteps(steps, st.scope!, st.store!);
        notify(ctx, t("tree.followed", { summary: describeSummary(summary) }));
      });
    st.mutations.add(pending);
    try { await pending; }
    catch (error) { this.warn(ctx, t("tree.restoreFailed", { msg: (error as Error).message })); }
    finally { st.mutations.delete(pending); }
    if (!st.closing && this.states.get(st.sessionId) === st) this.updateStatus(ctx);
  };

  private async navigate(st: SessionState, ctx: ExtensionCommandContext, targetId: string): Promise<boolean> {
    if (!this.singleTreeWriter(st)) throw new Error(t("safe.owner"));
    const target = treeTarget(ctx, targetId);
    if (!target || st.ownNav) throw new Error(t("safe.treeMismatch"));
    st.nav = null;
    st.ownNav = { targetId, old: ctx.sessionManager.getLeafId() };
    try {
      const result = await ctx.navigateTree(targetId, { summarize: false });
      return !result.cancelled && ctx.sessionManager.getLeafId() === target.leaf;
    } finally { st.nav = null; st.ownNav = null; }
  }

  private async mutate(ctx: ExtensionCommandContext, action: (st: SessionState) => Promise<void>, recover = false): Promise<void> {
    await ctx.waitForIdle();
    await this.settlePending();
    const st = this.state(ctx);
    if (!st.ready || !st.store || !st.scope) { this.warn(ctx, this.unavailableMessage(st)); return; }
    if (!st.enabled || st.closing) { this.warn(ctx, t("common.disabled")); return; }
    if (st.settings.mode === "readonly") { this.warn(ctx, t("safe.readonly")); return; }
    const p = st.store.withWorkspaceWrite(async () => {
      await this.assertWritable(st, ctx, recover);
      await action(st);
    });
    st.mutations.add(p);
    try { await p; }
    catch (error) { this.warn(ctx, t("recover.failed", { msg: (error as Error).message })); }
    finally { st.mutations.delete(p); }
  }

  private unavailableMessage(st: SessionState): string {
    return t("common.unavailable", { reason: st.reason ?? t("common.notInitialized") });
  }

  private async prepareAndRunGitActions(st: SessionState, ctx: ExtensionCommandContext, turn: TurnRecord, steps: PlanStep[], beforeWrite: () => Promise<boolean>, preserveSourceTip: boolean): Promise<{ ok: boolean; indexPlans: Array<{ project: Project; plan: GitActionPlan }> }> {
    const deps: ActionDeps = { git: st.git!, store: st.store! };
    const uf = st.settings.untrackedFiles;
    const actions: Array<{ project: Project; plan: GitActionPlan }> = [];
    const indexPlans: Array<{ project: Project; plan: GitActionPlan }> = [];
    for (const pt of turn.projects) {
      if (pt.project === ROOT_FILES_REL) continue;
      const project = projectByRel(st.scope!, pt.project);
      if (!project) return { ok: false, indexPlans: [] };
      const step = steps.find((s) => s.project.rel === pt.project);
      const checkout = await planCheckoutBefore(deps, project, pt, step, uf, preserveSourceTip);
      const candidates = preserveSourceTip ? [checkout] : [planUndoCommit(deps, project, pt), checkout];
      for (const plan of candidates) {
        if (!plan.applicable) continue;
        if (!plan.ok) {
          this.warn(ctx, t("undo.skipAction", { title: actionTitle(plan.kind), msg: plan.message }));
          return { ok: false, indexPlans: [] };
        }
        actions.push({ project, plan });
      }
      const indexPlan = preserveSourceTip ? undefined : await planRestoreIndex(deps, project, pt);
      if (indexPlan?.applicable) {
        if (!indexPlan.ok) {
          this.warn(ctx, t("undo.skipIndex", { msg: indexPlan.message }));
          return { ok: false, indexPlans: [] };
        }
        indexPlans.push({ project, plan: indexPlan });
      }
    }

    if (preserveSourceTip && actions.length !== 1) return { ok: false, indexPlans: [] };
    for (const { plan } of [...actions, ...indexPlans]) {
      const warn = plan.warning ? t("undo.confirmWarn", { warning: plan.warning }) : "";
      if (!(await confirmAction(ctx, actionTitle(plan.kind), t("undo.confirm", { msg: plan.message, cmd: plan.cmd, warn })))) return { ok: false, indexPlans: [] };
      if (plan.warning && !(await confirmAction(ctx, t("undo.confirmAgain"), plan.warning))) return { ok: false, indexPlans: [] };
    }

    const relevantProjects = preserveSourceTip ? actions.map(({ project }) => project) : st.scope!.projects.filter((p) => p.rel !== ROOT_FILES_REL);
    const rescue = await rescueSnapshot(deps, relevantProjects, uf);
    if (rescue) notify(ctx, t("undo.rescue", { dir: rescue.dir, n: rescue.files }));
    for (const { plan } of [...actions, ...indexPlans]) {
      const issue = await plan.preflight();
      if (issue) { this.warn(ctx, issue); return { ok: false, indexPlans: [] }; }
    }
    await preflightSteps([...steps, ...preTurnDirtySteps(turn, st.scope!)], st.scope!, st.store!);
    if (!(await beforeWrite())) return { ok: false, indexPlans: [] };
    const conflicts = await checkSteps([...steps, ...preTurnDirtySteps(turn, st.scope!)], st.scope!);
    if (conflicts.length) throw new Error(describeConflicts(conflicts));
    for (const { plan } of actions) {
      const result = await plan.run();
      notify(ctx, `${actionTitle(result.kind)}：${result.message}`, result.status === "done" ? "info" : "warning");
      if (result.status !== "done") {
        this.warn(ctx, t("undo.gitFailed"));
        return { ok: false, indexPlans: [] };
      }
    }
    return { ok: true, indexPlans };
  }

  private previewUndo = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    await ctx.waitForIdle();
    await this.settlePending();
    const st = this.state(ctx);
    try {
      if (!st.ready || !st.store || !st.scope) {
        this.warn(ctx, this.unavailableMessage(st));
        return;
      }
      await Promise.allSettled([...st.mutations]);
      const flags = parseFlags(args);
      if (!flags.valid || !flags.dryRun) throw new Error(t("safe.flags"));
      if (!ctx.isProjectTrusted()) throw new Error(t("safe.untrusted"));
      const ids = branchIds(ctx.sessionManager.getBranch());
      const undone = new Set(st.redo.map((item) => item.turnId));
      const turn = appliedTurns(st.turns, ids)
        .filter((item) => item.anchorVersion === 2 && turnHasChanges(item) && !undone.has(item.id))
        .filter((item) => item.projects.some((project) => project.files.length))
        .at(-1);
      if (!turn) {
        notify(ctx, t("undo.nothing"));
        return;
      }
      const steps = stepsForTurn(turn, "undo", st.scope);
      const preview = await previewSteps(steps, st.scope, st.store);
      notify(ctx, t("undo.preview", {
        digest: preview.digest,
        lines: preview.lines.join("\n"),
        untracked: turn.projects.find((project) => project.files.length)?.untrackedFiles ?? "unknown",
      }));
    } catch (error) {
      this.warn(ctx, t("undo.previewFailed", { msg: (error as Error).message }));
    }
  };

  private cmdUndo = (args: string, ctx: ExtensionCommandContext): Promise<void> =>
    parseFlags(args).dryRun ? this.previewUndo(args, ctx) : this.mutate(ctx, async (st) => {
    const ids = branchIds(ctx.sessionManager.getBranch());
    const undone = new Set(st.redo.map((r) => r.turnId));
    const flags = parseFlags(args);
    if (!flags.valid) throw new Error(t("safe.flags"));
    if (st.settings.mode === "review" && (!flags.filesOnly || flags.convOnly || flags.withConversation || flags.git || !flags.apply)) {
      throw new Error(t("safe.applyRequired"));
    }
    const turns = appliedTurns(st.turns, ids).filter((tp) => tp.anchorVersion === 2 && turnHasChanges(tp) && !undone.has(tp.id));
    const explicitFile = flags.filesOnly || (ctx.mode !== "tui" && !flags.convOnly && !flags.withConversation && !flags.git);
    const turn = turns.filter((tp) => !explicitFile || tp.projects.some((p) => p.files.length)).at(-1);
    if (!turn) { notify(ctx, t("undo.nothing")); return; }
    const owner = this.singleTreeWriter(st);
    const canConv = owner && turn.canUndoConversation === true && semanticLeaf(ctx) === turn.finalLeafId;
    const hasGit = canConv && st.settings.gitActions && turn.projects.some(projectTurnHasGitChanges);
    const hasFiles = turn.projects.some((p) => p.files.length);
    const L = undoLabels();
    let mode: UndoMode;
    if (ctx.mode === "tui" && !args.trim()) {
      const options = [...(canConv ? [L.filesConv, L.conv] : []), ...(hasFiles ? [L.files] : []), ...(hasGit ? [L.filesConvGit] : [])];
      if (!options.length) { this.warn(ctx, t("safe.owner")); return; }
      const choice = await selectChoice(ctx, t("undo.title", { seq: turn.seq, prompt: truncateText(turn.prompt, 50), desc: describeTurn(turn) }), [...options, L.cancel]);
      if (!choice || !options.includes(choice)) return;
      mode = choice === L.conv ? "conv" : choice === L.files ? "files" : choice === L.filesConvGit ? "files+conv+git" : "files+conv";
    } else {
      mode = flags.git ? "files+conv+git" : flags.convOnly ? "conv" : flags.withConversation ? "files+conv" : "files";
    }
    if (mode.includes("conv") && !canConv) { this.warn(ctx, t("safe.owner")); return; }
    if (mode === "files+conv+git" && (!hasGit || !hasUI(ctx))) { this.warn(ctx, t("safe.gitDisabled")); return; }
    const [onlyProject] = turn.projects;
    const preserveSourceTip = mode === "files+conv+git" && turn.projects.length === 1 && onlyProject.project !== ROOT_FILES_REL &&
      onlyProject.headBefore.ref !== onlyProject.headAfter.ref && onlyProject.commitsCreated > 0;
    const steps = stepsForTurn(turn, "undo", st.scope!);
    const protectedSteps = mode === "files+conv+git" ? preTurnDirtySteps(turn, st.scope!) : [];
    if (st.settings.mode === "review") {
      const preview = await previewSteps(steps, st.scope!, st.store!);
      if (preview.digest !== flags.apply) throw new Error(t("safe.planChanged"));
    }
    if (mode.includes("files")) await preflightSteps([...steps, ...protectedSteps], st.scope!, st.store!);
    let moved = false, completed = false;
    const move = async () => {
      if (!mode.includes("conv")) return true;
      if (semanticLeaf(ctx) !== turn.finalLeafId) return false;
      // Selecting the verified user entry moves to its actual parent (including null).
      moved = await this.navigate(st, ctx, turn.userEntryId);
      if (!moved) this.warn(ctx, t("safe.navCancelled"));
      return moved;
    };
    const execute = async (): Promise<boolean> => {
      let prepared: Awaited<ReturnType<Runtime["prepareAndRunGitActions"]>> | undefined;
      if (mode === "files+conv+git") {
        prepared = await this.prepareAndRunGitActions(st, ctx, turn, steps, move, preserveSourceTip);
        if (!prepared.ok) return false;
        if (preserveSourceTip) return true; // Git already verified the restored files and index.
      } else if (!(await move())) return false;
      if (mode.includes("files") && steps.length) {
        const summary = await applySteps(steps, st.scope!, st.store!, { allowAlreadyWritten: mode === "files+conv+git", compensateOnFailure: st.settings.mode === "review" && mode === "files" });
        notify(ctx, t("undo.filesRestored", { summary: describeSummary(summary) }));
      }
      if (protectedSteps.length) await applyPreTurnDirtySteps(protectedSteps, st.scope!, st.store!);
      if (prepared) for (const { plan } of prepared.indexPlans) {
        const result = await plan.run();
        notify(ctx, t("undo.indexResult", { msg: result.message }), result.status === "done" ? "info" : "warning");
        if (result.status !== "done") { this.warn(ctx, t("undo.gitFailed")); return false; }
      }
      return true;
    };
    try {
      const ran = mode === "files+conv+git" ? await withGitCompound(st.store!, turn.id, execute) : await execute();
      if (!ran) return;
      if (preserveSourceTip) st.redo = []; // Do not replay feature files into the original branch.
      else st.redo.push({ turnId: turn.id, mode, originLeaf: semanticLeaf(ctx) });
      await this.persistRedo(st);
      completed = true;
      if (moved) ctx.ui.setEditorText(turn.prompt);
      this.updateStatus(ctx);
      if (mode !== "files+conv+git") this.suggestGitCommands(ctx, turn, mode);
    } finally { if (moved && !completed) this.warn(ctx, t("safe.partial")); }
  });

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

  private previewRedo = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    await ctx.waitForIdle();
    await this.settlePending();
    const st = this.state(ctx);
    try {
      if (!st.ready || !st.store || !st.scope) { this.warn(ctx, this.unavailableMessage(st)); return; }
      const flags = parseFlags(args);
      if (!flags.valid || !flags.dryRun) throw new Error(t("safe.flags"));
      if (!ctx.isProjectTrusted()) throw new Error(t("safe.untrusted"));
      const item = st.redo.at(-1);
      if (!item) { notify(ctx, t("redo.nothing")); return; }
      if (item.originLeaf !== semanticLeaf(ctx)) throw new Error(t("safe.redoOrigin"));
      const turn = st.turns.find((entry) => entry.id === item.turnId);
      if (!turn || turn.anchorVersion !== 2 || item.mode !== "files") throw new Error(t("safe.previewFilesOnly"));
      const steps = stepsForTurn(turn, "redo", st.scope);
      const preview = await previewSteps(steps, st.scope, st.store);
      notify(ctx, t("undo.preview", {
        digest: preview.digest,
        lines: preview.lines.join("\n"),
        untracked: turn.projects.find((project) => project.files.length)?.untrackedFiles ?? "unknown",
      }));
    } catch (error) {
      this.warn(ctx, t("undo.previewFailed", { msg: (error as Error).message }));
    }
  };

  private cmdRedo = (args: string, ctx: ExtensionCommandContext): Promise<void> =>
    parseFlags(args).dryRun ? this.previewRedo(args, ctx) : this.mutate(ctx, async (st) => {
    const item = st.redo.at(-1);
    if (!item) { notify(ctx, t("redo.nothing")); return; }
    if (item.originLeaf !== semanticLeaf(ctx)) { this.warn(ctx, t("safe.redoOrigin")); return; }
    const turn = st.turns.find((tp) => tp.id === item.turnId);
    if (!turn || turn.anchorVersion !== 2) { this.warn(ctx, t("redo.turnMissing")); return; }
    const withConv = item.mode.includes("conv");
    if (withConv && !this.singleTreeWriter(st)) { this.warn(ctx, t("safe.owner")); return; }
    const steps = item.mode.includes("files") ? stepsForTurn(turn, "redo", st.scope!) : [];
    if (st.settings.mode === "review") {
      const flags = parseFlags(args);
      if (!flags.valid || item.mode !== "files" || !flags.filesOnly || !flags.apply) throw new Error(t("safe.applyRequired"));
      const preview = await previewSteps(steps, st.scope!, st.store!);
      if (preview.digest !== flags.apply) throw new Error(t("safe.planChanged"));
    }
    if (steps.length) await preflightSteps(steps, st.scope!, st.store!);
    let moved = false, completed = false;
    try {
      if (withConv) {
        if (treeTarget(ctx, turn.finalLeafId)?.leaf !== turn.finalLeafId) throw new Error(t("safe.treeMismatch"));
        moved = await this.navigate(st, ctx, turn.finalLeafId);
        if (!moved) { this.warn(ctx, t("safe.navCancelled")); return; }
      }
      if (steps.length) {
        const summary = await applySteps(steps, st.scope!, st.store!, { compensateOnFailure: st.settings.mode === "review" && item.mode === "files" });
        notify(ctx, t("redo.files", { summary: describeSummary(summary) }));
      }
      st.redo.pop();
      await this.persistRedo(st);
      completed = true;
      this.updateStatus(ctx);
    } finally { if (moved && !completed) this.warn(ctx, t("safe.partial")); }
  });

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
    if (ctx.mode === "tui") await showPatch(ctx, header, entry.project === ROOT_FILES_REL || entry.project === "." ? entry.file.path : `${entry.project}/${entry.file.path}`, lines);
    else notify(ctx, lines.join("\n"));
  };

  private cmdRecover = (ctx: ExtensionCommandContext): Promise<void> => this.mutate(ctx, async (st) => {
    const summary = await recoverJournal(st.store!, st.scope!);
    if (summary) {
      // Recovery cannot reconstruct the user's original redo intent safely; invalidate it explicitly.
      st.redo = [];
      await this.persistRedo(st);
    }
    notify(ctx, summary ? t("recover.done", { summary: describeSummary(summary) }) : t("recover.none"));
  }, true);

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
    if (sub === "settings") {
      await this.cmdSettings(ctx);
      return;
    }
    if (sub !== "" && sub !== "status") {
      // Former on/off/lang/mode subcommands live in /workspace-history settings now.
      notify(ctx, t("status.usage"), "warning");
      return;
    }
    const ids = branchIds(ctx.sessionManager.getBranch());
    const turns = appliedTurns(st.turns, ids);
    const last = turns.filter(turnHasChanges).at(-1);
    const stateBytes = await st.store!.stateUsage().catch(() => -1);
    const lines = [
      t("status.line1", { state: st.enabled ? t("status.on") : t("status.off"), gitActions: st.settings.gitActions ? "" : t("status.gitActionsOff") }),
      t("status.policy", { mode: st.settings.mode, name: modeName(st.settings.mode), untracked: st.settings.untrackedFiles }),
      st.scope
        ? st.scope.kind === "none" ? t("status.scopeNone") : t("status.scope", { kind: st.scope.kind === "repo" ? t("scope.repoKind") : t("scope.gitKind"), root: st.scope.workspaceRoot, n: st.scope.projects.filter((p) => p.rel !== ROOT_FILES_REL).length, list: st.scope.projects.filter((p) => p.rel !== ROOT_FILES_REL).map((p) => p.rel).join(", ") })
        : t("status.scopeNone"),
      t("status.storage", { dir: st.storage.stateDir }),
      t("status.quota", { used: stateBytes < 0 ? "unknown" : formatBytes(stateBytes), max: formatBytes(st.settings.maxStateBytes) }),
      t("status.language", { lang: langName(getLang()) }),
      t("safe.scope", { tree: this.singleTreeWriter(st) ? "on" : "off", files: st.scope?.rootFiles?.join(", ") || "—" }),
      t("status.branch", { n: turns.length, last: last ? t("status.last", { n: last.projects.reduce((acc, p) => acc + p.files.length, 0), git: last.projects.some(projectTurnHasGitChanges) ? t("status.lastGit") : "" }) : "" }),
    ];
    if (st.lastWarning) lines.push(t("safe.lastWarning", { msg: truncateText(st.lastWarning, 300) }));
    if (st.scope?.skipped.length) lines.push(t("status.skipped", { list: st.scope.skipped.join(", ") }));
    notify(ctx, lines.join("\n"));
  };

  /** Shared by the settings page. Rejects with a user-facing message. */
  private async changeEnabled(st: SessionState, ctx: ExtensionCommandContext, enabled: boolean): Promise<void> {
    if (st.closing || st.mutations.size) throw new Error(t("safe.policyBusy"));
    ++st.generation; ++st.navEpoch; st.nav = null;
    if (!enabled) { st.enabled = false; st.pending = null; st.capture?.cancel(); }
    try { await st.store!.withWorkspaceWrite(() => setEnabledFlag(st.storage!, enabled)); }
    catch (error) { throw new Error(t("safe.configFailed", { msg: (error as Error).message })); }
    st.enabled = enabled;
    if (!await within(Promise.all([this.settlePending(), st.capture?.drain()]), 2000)) this.warn(ctx, t("safe.draining"));
    this.updateStatus(ctx);
  }

  private async changeLanguage(st: SessionState, ctx: ExtensionCommandContext, language: Lang): Promise<void> {
    if (st.closing || st.mutations.size) throw new Error(t("safe.policyBusy"));
    try { await st.store!.withWorkspaceWrite(() => setLanguageFlag(st.storage!, language)); }
    catch (error) { throw new Error(t("safe.configFailed", { msg: (error as Error).message })); }
    setLang(language);
    this.updateStatus(ctx);
  }

  /** Writes the mode flag (undefined clears it) and applies it to this session. The caller handles confirmation. */
  private async changeMode(st: SessionState, ctx: ExtensionCommandContext, mode: OperationMode | undefined): Promise<void> {
    if (st.closing || st.mutations.size) throw new Error(t("safe.policyBusy"));
    try {
      await st.store!.withWorkspaceWrite(() => setModeFlag(st.storage!, mode));
      if (mode) st.settings.mode = mode;
      else st.settings.mode = (await this.policy(await resolveStorage(st.scope!.workspaceRoot, this.configDirName, { trusted: ctx.isProjectTrusted() }))).settings.mode;
    } catch (error) { throw new Error(t("safe.configFailed", { msg: (error as Error).message })); }
    this.updateStatus(ctx);
  }

  /** What the settings page shows: the three runtime switches with their source, plus file-only settings. */
  private async settingsView(st: SessionState): Promise<SettingsView> {
    const s = st.settings;
    const bytes = (n: number) => formatBytes(n);
    const flag = (value: boolean) => (value ? "true" : "false");
    return {
      configPath: st.storage!.configPath,
      enabled: st.enabled, enabledFromFlag: (await readEnabledFlag(st.storage!.configPath)) !== undefined,
      language: getLang(), languageFromFlag: (await readLanguageFlag(st.storage!.configPath)) !== undefined,
      mode: s.mode, modeFromFlag: (await readModeFlag(st.storage!.configPath)) !== undefined,
      file: [
        { key: "treeRestore", value: flag(s.treeRestore), gloss: t("settings.file.treeRestore") },
        { key: "gitActions", value: flag(s.gitActions), gloss: t("settings.file.gitActions") },
        { key: "untrackedFiles", value: s.untrackedFiles, gloss: t("settings.file.untrackedFiles") },
        { key: "log", value: flag(s.log), gloss: t("settings.file.log") },
        { key: "rootFiles", value: s.rootFiles.length ? s.rootFiles.join(", ") : t("settings.file.none"), gloss: t("settings.file.rootFiles") },
        { key: "retainSessions", value: String(s.retainSessions), gloss: t("settings.file.retainSessions") },
        { key: "maxConcurrency", value: String(s.maxConcurrency), gloss: t("settings.file.maxConcurrency") },
        { key: "maxFileBytes", value: bytes(s.maxFileBytes), gloss: t("settings.file.maxFileBytes") },
        { key: "maxTurnBytes", value: bytes(s.maxTurnBytes), gloss: t("settings.file.maxTurnBytes") },
        { key: "maxPathsPerTurn", value: String(s.maxPathsPerTurn), gloss: t("settings.file.maxPathsPerTurn") },
        { key: "turnTimeoutMs", value: String(s.turnTimeoutMs), gloss: t("settings.file.turnTimeoutMs") },
        { key: "gitTimeoutMs", value: String(s.gitTimeoutMs), gloss: t("settings.file.gitTimeoutMs") },
        { key: "maxGitOutputBytes", value: bytes(s.maxGitOutputBytes), gloss: t("settings.file.maxGitOutputBytes") },
        { key: "maxStoreBytes", value: bytes(s.maxStoreBytes), gloss: t("settings.file.maxStoreBytes") },
        { key: "maxStateBytes", value: bytes(s.maxStateBytes), gloss: t("settings.file.maxStateBytes") },
      ],
    };
  }

  private async cmdSettings(ctx: ExtensionCommandContext): Promise<void> {
    const st = this.state(ctx);
    if (!st.ready || !st.storage || !st.store || !st.scope) {
      notify(ctx, t("status.unavailable", { reason: st.reason ?? t("common.notInitialized") }), "warning");
      return;
    }
    const model: SettingsModel = {
      view: () => this.settingsView(st),
      setEnabled: (value) => this.changeEnabled(st, ctx, value),
      setLanguage: (value) => this.changeLanguage(st, ctx, value),
      setMode: (value) => this.changeMode(st, ctx, value),
    };
    await openSettings(ctx, model);
  }

  /** /undo, /redo and /diff are this extension's commands (there is no /workspace-history form). When another
   * extension registers the same name, pi suffixes every duplicate (/undo:1, /undo:2); the warning below names
   * the one that belongs to us. Command discovery proves a collision, not its absence. */
  private registerAliases(ctx: ExtensionContext): void {
    if (this.aliasesRegistered) return;
    this.aliasesRegistered = true;
    this.pi.registerCommand("undo", {
      description: t("cmd.undo"),
      handler: this.cmdUndo,
      getArgumentCompletions: (prefix) => ["--files-only", "--conv-only", "--with-conversation", "--git", "--dry-run", "--apply="].filter((f) => f.startsWith(prefix)).map((value) => ({ value, label: value })),
    });
    this.pi.registerCommand("redo", { description: t("cmd.redo"), handler: this.cmdRedo });
    this.pi.registerCommand("diff", { description: t("cmd.diff"), handler: this.cmdDiff });
    try {
      const all = this.pi.getCommands();
      const mine = all.find((command) => command.name.replace(/:\d+$/, "") === "workspace-history")?.sourceInfo?.path;
      if (mine === undefined) return;
      const renamed = all.filter((command) => command.sourceInfo?.path === mine && command.name !== command.name.replace(/:\d+$/, ""));
      if (renamed.length) this.warn(ctx, t("init.commandsRenamed", { list: renamed.map((command) => `/${command.name}`).join(", ") }));
    } catch { /* a host without command discovery: nothing to report */ }
  }

  register(): void {
    this.pi.on("session_start", this.onSessionStart);
    this.pi.on("session_shutdown", this.onSessionShutdown);
    this.pi.on("before_agent_start", this.onBeforeAgentStart);
    this.pi.on("message_start", (event, ctx) => { if (event.message.role === "assistant") this.bindTrigger(this.state(ctx), ctx); });
    this.pi.on("tool_call", this.onToolCall);
    this.pi.on("agent_settled", this.onAgentSettled);
    this.pi.on("session_before_tree", this.onSessionBeforeTree);
    this.pi.on("session_tree", this.onSessionTree);

    this.pi.registerCommand("workspace-history", {
      description: t("cmd.workspaceHistory"),
      handler: this.cmdWorkspaceHistory,
      getArgumentCompletions: (prefix) => ["status", "recover", "undo", "redo", "diff", "settings"].filter((f) => f.startsWith(prefix)).map((value) => ({ value, label: value })),
    });
  }
}

function langName(lang: string): string {
  return t(`status.langName.${canonicalLang(lang) ?? "en"}`);
}

function modeName(mode: OperationMode): string {
  return t(`mode.name.${mode}`);
}

function parseFlags(args: string) {
  const toks = args.trim().split(/\s+/).filter(Boolean);
  const filesOnly = toks.includes("--files-only"), convOnly = toks.includes("--conv-only"), withConversation = toks.includes("--with-conversation"), git = toks.includes("--git");
  const dryRun = toks.includes("--dry-run");
  const applyFlags = toks.filter((token) => token.startsWith("--apply="));
  const apply = applyFlags.length === 1 && /^--apply=[0-9a-f]{64}$/.test(applyFlags[0]) ? applyFlags[0].slice(8) : undefined;
  return {
    filesOnly, convOnly, withConversation, git, dryRun, apply,
    valid: [filesOnly, convOnly, withConversation || git].filter(Boolean).length <= 1 &&
      applyFlags.length <= 1 && (!applyFlags.length || apply !== undefined) &&
      (!dryRun || (!convOnly && !withConversation && !git && !applyFlags.length)) &&
      toks.every((s) => ["--files-only", "--conv-only", "--with-conversation", "--git", "--dry-run"].includes(s) || s.startsWith("--apply=")),
  };
}

export function createExtension(pi: ExtensionAPI, configDirName: string): Runtime {
  const rt = new Runtime(pi, configDirName);
  rt.register();
  return rt;
}
