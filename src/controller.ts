import path from "node:path";
import { Alignment, alignmentSummary, requiresReview } from "./alignment.ts";
import { TurnActivity, assertOwnership, ownershipSummary, restricted } from "./attribution.ts";
import { COVERAGE, conversationRecord, earlierUndoSource, fileName, isObservation, markFiles, matchedSubset, parseFlags, pathsOf, redoTurn, restoreApplicationState, saveHistory, subset, undoTarget, type Observation, type Undone } from "./history.ts";
import { optionRows, parseOption } from "./settings-options.ts";
import type { AgentSettledEvent, BeforeAgentStartEvent, ExtensionAPI, ExtensionCommandContext, ExtensionContext, SessionBeforeTreeEvent, SessionShutdownEvent, SessionStartEvent, SessionTreeEvent, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { Capture } from "./capture.ts";
import { isWithin } from "./capture-io.ts";
import { DEFAULT_SETTINGS, applyModeFlag, isFeatureEnabled, readEnabledFlag, readLanguageFlag, readModePolicy, readOptions, recordingPolicy, resolveLanguage, resolveStorage, setEnabledFlag, setLanguageFlag, setModeFlag, setOption } from "./config.ts";
import { fileLabel, renderFilePatch, summarizeTurn } from "./diff.ts";
import { GitRunner } from "./git.ts";
import { assertNoPendingGitIntent, withGitCompound, planCheckoutBefore, planRestoreIndex, planUndoCommit, rescueSnapshot, type ActionDeps, type GitActionPlan } from "./git-actions.ts";
import { configureLog, log } from "./logging.ts";
import { canonicalLang, getLang, setLang, t, type Lang } from "./i18n.ts";
import { openSettings, type SettingsModel, type SettingsView } from "./settings-ui.ts";
import { appliedTurns, applyPreTurnDirtySteps, applySteps, assertIdleTargets, branchIds, buildPlan, checkSteps, describeConflicts, describeSummary, planHasFiles, preflightSteps, preTurnDirtySteps, previewSteps, projectByRel, recoverJournal, stepsForTurn, summarizeFileChanges } from "./restore.ts";
import { Store } from "./store.ts";
import { changeOrigin, ROOT_FILES_REL, projectTurnHasGitChanges, turnHasChanges, type OperationMode, type PlanStep, type Project, type ProjectTurn, type RedoItem, type Scope, type Settings, type Storage, type TurnRecord, type UndoMode } from "./types.ts";
import { formatBytes, mapLimit, Mutex, nowIso, sha256, truncateText } from "./util.ts";
import { confirmAction, hasUI, notify, selectChoice, setStatus, showPatch, undoLabels } from "./ui.ts";
import { checkProject, checkRootFile, checkScope, configureProjects, configureRootFiles, resolveScope } from "./workspace.ts";

export const ANCHOR_TURN = "wsfp:turn";
export const ANCHOR_REDO = "wsfp:redo";

export type SessionEntry = ReturnType<ExtensionContext["sessionManager"]["getBranch"]>[number];
export type PiCtx = ExtensionCommandContext;
export type PiLike = ExtensionAPI;
type Submit = (execute: () => Promise<void>) => Promise<void>;
type ProjectAction = { project: Project; plan: GitActionPlan };
interface GitSelection { actions: ProjectAction[]; indexPlans: ProjectAction[] }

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
  /** Only the shared default is persisted. Never reuse another session's grant. */
  defaultMode: OperationMode;
  sessionMode?: OperationMode;
  modeEpoch?: string;
  modePaused: boolean;
  modeMutex: Mutex;
  modeRevision: number;
  planning: boolean;
  enabled: boolean;
  recordingEpoch?: string;
  changingRecording?: boolean;
  generation: number;
  turns: TurnRecord[];
  seq: number;
  observations: Observation[];
  alignment: Alignment;
  activity: TurnActivity;
  undone: Undone;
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
    aborted: turn.aborted,
    excluded: turn.excluded,
    canUndoConversation: turn.canUndoConversation !== false,
    anchorVersion: turn.anchorVersion,
    coverage: turn.coverage,
    files: turn.projects.reduce((n, p) => n + p.files.length, 0),
    headMoved: turn.projects.some((p) => p.headMoved),
    commitsCreated: turn.projects.reduce((n, p) => n + p.commitsCreated, 0),
    createdCommitShas: turn.projects.flatMap((p) => p.createdCommitShas ?? []),
    stagingChanged: turn.projects.some((p) => p.stagingChanged),
  };
}

function isPrivateEntry(type: string): boolean {
  return type === ANCHOR_REDO || type === ANCHOR_TURN || type === COVERAGE;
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
  return ctx.sessionManager.getBranch().findLast((e) => e.type !== "custom" || !isPrivateEntry(e.customType))?.id ?? null;
}

function treeTarget(ctx: ExtensionContext, id: string): { leaf: string | null } | null {
  const e = ctx.sessionManager.getEntry(id);
  if (!e) return null;
  return { leaf: e.type === "custom_message" || (e.type === "message" && e.message.role === "user") ? e.parentId : e.id };
}

function turnPrompt(turn: TurnRecord, limit = 50): string {
  return (turn.aborted ? t("undo.aborted") + " " : "") + truncateText(turn.prompt, limit);
}

function earlierNotice(source: TurnRecord | Observation, target: TurnRecord): string {
  return t("undo.earlier", { current: source.seq, status: source.aborted ? " " + t("undo.aborted") : "", target: target.seq });
}

/** Re-confirm after any local authority change, even a round trip back to the same mode. */
function reviewDigest(st: SessionState, plan: string, source?: TurnRecord | Observation): string {
  return sha256(JSON.stringify(["wsfp:review-v3", st.sessionId, st.settings.mode, st.modeEpoch,
    st.modeRevision, source?.id, source?.finalLeafId, plan]));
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
  return lines.join(" · ");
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
        defaultMode: DEFAULT_SETTINGS.mode,
        modePaused: false,
        modeMutex: new Mutex(),
        modeRevision: 0,
        planning: false,
        enabled: true,
        generation: 0,
        turns: [],
        seq: 0,
        observations: [],
        alignment: new Alignment(),
        activity: new TurnActivity(),
        undone: new Map(),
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

  /** Apply project settings (or test overrides), then local option and mode overrides. */
  private async policy(storage: Storage): Promise<string | undefined> {
    storage.settings = { ...storage.settings, ...this.policyOverrides, ...await readOptions(storage.configPath) };
    return applyModeFlag(storage);
  }

  /** An external default change is not a grant. An explicit session choice is independent. */
  private async refreshMode(st: SessionState, ctx: ExtensionContext, project?: Settings): Promise<void> {
    if (!ctx.isProjectTrusted() || !st.ready || st.closing) return;
    const settings = project ?? await this.projectSettings(st);
    const policy = await readModePolicy(st.storage!.configPath);
    const next = policy.mode ?? settings.mode;
    if (st.defaultMode === next && st.modeEpoch === policy.epoch) return;
    st.defaultMode = next;
    st.modeEpoch = policy.epoch;
    if (!st.sessionMode) {
      st.modePaused = next !== "readonly";
      st.settings.mode = "readonly";
      ++st.modeRevision;
      st.nav = null;
      this.warn(ctx, t(st.modePaused ? "status.modePaused" : "safe.scopeChanged"));
    }
    this.updateStatus(ctx);
  }

  /** Only a new turn may bind a new epoch. An off/on cycle must invalidate in-flight captures. */
  private async checkRecording(st: SessionState, ctx: ExtensionContext, begin = false): Promise<boolean> {
    if (st.changingRecording) return false;
    const generation = st.generation;
    let enabled = false, epoch: string | undefined;
    try {
      if (!ctx.isProjectTrusted()) throw new Error(t("safe.untrusted"));
      const settings = await this.projectSettings(st);
      if (begin) await this.refreshMode(st, ctx, settings);
      ({ enabled, epoch } = await recordingPolicy({ ...st.storage!, settings }));
    } catch (error) {
      this.warn(ctx, (error as Error).message);
    }
    if (generation !== st.generation || st.changingRecording) return false;
    const previous = st.enabled;
    st.enabled = enabled;
    if (begin) st.recordingEpoch = epoch;
    const allowed = enabled && epoch === st.recordingEpoch;
    if (!allowed) {
      ++st.generation;
      st.pending = null;
      st.nav = null;
      st.capture?.cancel();
    }
    if (previous !== enabled) this.updateStatus(ctx);
    return allowed;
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
    const ids = branchIds(ctx.sessionManager.getBranch());
    const turns = appliedTurns(st.turns, ids).filter(turnHasChanges);
    const git = turns.at(-1)?.projects.some(projectTurnHasGitChanges) ? " ⚠git" : "";
    const mode = st.settings.mode + (st.modePaused ? " ⚠" : st.sessionMode ? "*" : "");
    setStatus(ctx, `⟲ wh:${mode} · ${turns.length} ↷${st.redo.length}${git}${st.alignment.needsCheck ? " ⚠nav" : ""}`);
  }

  private async persistRedo(st: SessionState): Promise<void> {
    this.pi.appendEntry(ANCHOR_REDO, saveHistory(st));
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
      st.modeEpoch = await this.policy(storage);
      st.defaultMode = storage.settings.mode;
      st.sessionMode = undefined;
      st.modePaused = false;
      git.configure(storage.settings.gitTimeoutMs, storage.settings.maxConcurrency, storage.settings.maxGitOutputBytes);
      await configureRootFiles(scope, ctx.cwd, storage.settings.rootFiles);
      await configureProjects(scope, storage.settings.projects);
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
      const store = new Store(storage.stateDir, st.sessionId, {
        workspaceRoot: scope.workspaceRoot, maxStoreBytes: storage.settings.maxStoreBytes, maxStateBytes: storage.settings.maxStateBytes,
        guardCapture: async () => {
          if (!await this.checkRecording(st, ctx)) throw new Error(t("safe.scopeChanged"));
        },
      });
      st.store = store;
      await store.openSession();
      const recording = await recordingPolicy(storage);
      st.enabled = recording.enabled;
      st.recordingEpoch = recording.epoch;
      st.capture = new Capture(scope, git, store, storage.settings, (m) => this.warn(ctx, m));
      st.turns = await store.loadTurns();
      for (const turn of st.turns) if (turn.anchorVersion !== 2) turn.canUndoConversation = false;
      const entries = ctx.sessionManager.getEntries();
      const latest = entries.findLast((e) => e.type === "custom" && e.customType === ANCHOR_REDO);
      const canRedo = !!latest && ctx.sessionManager.getBranch().some((e) => e.id === latest.id) && !await store.redoRetired(latest.id);
      Object.assign(st, restoreApplicationState(latest?.type === "custom" ? latest.data : undefined, canRedo, st.turns));
      st.seq = st.turns.reduce((n, tp) => Math.max(n, tp.seq), 0);
      const known = new Set(st.turns.map((tp) => tp.id));
      for (const e of entries) {
        if (e.type !== "custom") continue;
        if (e.customType === COVERAGE && isObservation(e.data)) {
          st.observations.push(e.data);
          st.seq = Math.max(st.seq, e.data.seq);
        }
        if (e.customType === ANCHOR_TURN && e.data && typeof e.data === "object") {
          const d = e.data as Partial<TurnRecord>;
          if (typeof d.id === "string" && !known.has(d.id)) {
            st.turns.push({ ...(d as TurnRecord), sessionId: st.sessionId, projects: [], settledAt: "", startedAt: "", canUndoConversation: d.canUndoConversation !== false });
            st.seq = Math.max(st.seq, d.seq ?? 0);
          }
        }
      }
      if (await store.readJournal()) this.warn(ctx, t("recover.pending"));
      if (st.enabled && !await store.tryCleanupOldSessions(st.settings.retainSessions)) notify(ctx, t("ownership.cleanup"), "info");
      if (st.turns.length) st.alignment.track(st, undefined, branchIds(ctx.sessionManager.getBranch()));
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

  private finishTurn(ctx: ExtensionContext, finalLeafId: string, aborted?: boolean): Promise<void> {
    const st = this.state(ctx);
    if (!st.capture || !st.store || !st.capture.active) return Promise.resolve();
    this.bindTrigger(st, ctx);
    const trigger = st.pending;
    st.pending = null;
    const generation = st.generation;
    const prompt = st.capture.currentPrompt, seq = ++st.seq;
    const observation = (status: Observation["status"], excluded?: number) => {
      if (!finalLeafId || generation !== st.generation || !st.enabled) return;
      const o: Observation = { seq, status, id: `o-${seq}-${finalLeafId}`, finalLeafId, prompt, aborted, excluded,
        userEntryId: trigger?.bound?.id ?? "", conversation: !!trigger?.bound && !trigger.custom && !trigger.ambiguous };
      st.observations.push(o);
      if (semanticLeaf(ctx) === finalLeafId) this.pi.appendEntry("wsfp:coverage", o);
      if (status === "external") this.warn(ctx, t("ownership.external", { seq }));
      else if (status !== "empty") this.warn(ctx, t("safe.gap", { seq }));
    };
    return this.track((async () => {
      try {
        if (!await this.checkRecording(st, ctx) || generation !== st.generation) return;
        const turn = await st.capture!.settle({ seq, sessionId: st.sessionId, finalLeafId, generation });
        if (generation !== st.generation || !await this.checkRecording(st, ctx)) return;
        const ids = branchIds(branchAt(ctx, finalLeafId || null));
        if (!trigger?.bound || trigger.ambiguous || !ids.has(trigger.bound.id)) {
          observation("failed");
          this.warn(ctx, t("safe.unbound"));
          return;
        }
        if (!turn) {
          // A successful file tool with no verified change may have written outside coverage.
          observation(st.capture!.failed ? "failed" : st.capture!.coverageGap || st.activity.wrote ? "partial" : "empty");
          this.updateStatus(ctx);
          return;
        }
        if (turn.coverage === "partial") this.warn(ctx, t("safe.coverage", { seq }));
        turn.aborted = aborted;
        turn.userEntryId = trigger.bound.id;
        turn.beforeLeafId = trigger.bound.parent ?? ""; // old on-disk field; navigation uses userEntryId, never this sentinel
        turn.canUndoConversation = !trigger.custom && treeTarget(ctx, finalLeafId)?.leaf === finalLeafId;
        turn.anchorVersion = 2;
        await st.activity.attribute(st.store!, st.scope!, turn);
        if (st.activity.readOnly || !turnHasChanges(turn)) {
          observation(turn.coverage === "partial" ? "partial" : "external", turn.excluded);
          this.updateStatus(ctx);
          return;
        }
        if (turn.excluded) this.warn(ctx, t("ownership.excluded", { n: turn.excluded }));
        const shared = turn.projects.flatMap(p => p.files).filter(f => f.attribution === "shared").length;
        if (shared) this.warn(ctx, t("activity.overlap", { n: shared }));
        st.alignment.noteBasis(st, ids, turn);
        await st.store!.appendTurn(turn);
        st.turns.push(turn);
        if (semanticLeaf(ctx) === finalLeafId && st.enabled && st.generation === generation) this.pi.appendEntry(ANCHOR_TURN, anchorOf(turn));
        this.updateStatus(ctx);
        await log(`turn recorded seq=${turn.seq} files=${turn.projects.reduce((n, pp) => n + pp.files.length, 0)}`);
      } catch (error) {
        if (!st.observations.some((o) => o.seq === seq)) observation("failed");
        this.warn(ctx, t("settle.failed", { msg: (error as Error).message }));
      } finally {
        await this.endActivity(st, ctx);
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
    if (!st.ready || !st.capture || st.closing || st.changingRecording) return;
    if (st.mutations.size) { this.warn(ctx, t("safe.restoreBusy")); return; }
    ++st.navEpoch;
    if (!await within(this.settlePending(), Math.min(3000, st.settings.turnTimeoutMs))) { this.warn(ctx, t("safe.draining")); return; }
    if (st.capture.active) {
      st.capture.cancel();
      this.warn(ctx, t("capture.overlap"));
    }
    if (!await within(st.capture.drain(), Math.min(2000, st.settings.turnTimeoutMs))) { this.warn(ctx, t("safe.draining")); return; }
    await this.endActivity(st, ctx);
    if (!await this.checkRecording(st, ctx, true) || st.closing) return;
    st.nav = null;
    if (st.redo.length) {
      st.redo = [];
      await this.persistRedo(st);
    }
    st.activity = new TurnActivity();
    try { await st.activity.begin(st.store!); }
    catch (error) { this.warn(ctx, (error as Error).message); }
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

  private async endActivity(st: SessionState, ctx: ExtensionContext): Promise<void> {
    st.activity = new TurnActivity();
    try { await st.store?.clearFileActivity(); }
    catch (error) { this.warn(ctx, (error as Error).message); }
  }


  onToolCall = async (event: ToolCallEvent, ctx: ExtensionContext): Promise<void | { block: true; reason: string }> => {
    const st = this.state(ctx);
    this.bindTrigger(st, ctx);
    if (!st.capture?.active) return;
    await st.capture.waitBefore();
    st.activity.tool(event.toolName);
    if ((event.toolName === "edit" || event.toolName === "write") && typeof event.input?.path === "string") {
      if (!await this.checkRecording(st, ctx)) return;
      const absolute = path.resolve(ctx.cwd, event.input.path);
      if (st.store && st.scope && isWithin(st.scope.workspaceRoot, absolute) &&
          !isWithin(st.store.stateDir, absolute) && !/(?:^|[\\/])\.(?:git|repo)(?:[\\/]|$)/i.test(absolute)) {
        try {
          await st.activity.register(st.store, absolute);
        } catch (error) {
          const reason = t("activity.busy", { reason: (error as Error).message });
          this.warn(ctx, reason);
          return { block: true, reason };
        }
      }
      await st.capture.observeToolPath(absolute, {
        id: event.toolCallId, tool: event.toolName,
        edits: event.toolName === "edit" ? event.input.edits : undefined,
        expectedHash: event.toolName === "write" && typeof event.input.content === "string" ? sha256(event.input.content) : undefined,
      });
    }
  };

  onAgentSettled = (event: AgentSettledEvent, ctx: ExtensionContext): Promise<void> | undefined => {
    const st = this.state(ctx);
    if (!st.ready || !st.capture?.active || !st.enabled) return this.track(this.endActivity(st, ctx));
    return this.finishTurn(ctx, semanticLeaf(ctx) ?? "", event.aborted);
  };

  private singleTreeWriter(st: SessionState, tree = false): boolean {
    const s = st.settings;
    if (s.mode !== "direct" || !(tree ? s.treeRestore && s.fileRestore : s.conversationRestore ?? s.treeRestore)) return false;
    try {
      // The user must opt in to navigation or tree sync. Command discovery can detect known
      // conflicts but cannot prove that no other extension reacts to navigation.
      return !this.pi.getCommands().some((c) => /^(?:undo|redo):\d+$/.test(c.name) || c.name === "undo-cleanup" || /(?:^|[/@])(?:pi-undo-redo|pi-workspace-history)(?:$|[/@])/.test(c.sourceInfo?.path ?? ""));
    } catch { return false; }
  }

  private nativePlan(st: SessionState, ctx: ExtensionContext, from: string | null, to: string | null): PlanStep[] | null {
    const a = branchIds(branchAt(ctx, from)), b = branchIds(branchAt(ctx, to));
    if (st.observations.some((o) => o.status !== "empty" && a.has(o.finalLeafId) !== b.has(o.finalLeafId))) return null;
    // Do not navigate files through an incomplete history or a selectively undone turn.
    if (st.turns.some((tp) => (!tp.activity || restricted(tp) || tp.coverage === "partial" || st.undone.has(tp.id) || !turnHasChanges(tp)) && a.has(tp.finalLeafId) !== b.has(tp.finalLeafId))) return null;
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
    await mapLimit(scope.projects, st.settings.maxConcurrency, async (p) => {
      if (p.rel !== ROOT_FILES_REL) await checkProject(scope, p, st.git!);
    });
    await this.recheckPolicy(st, ctx);
    if (recover && !st.settings.fileRestore) throw new Error(t("safe.filesOff"));
    await assertNoPendingGitIntent(st.store!);
    if (!recover && await st.store!.readJournal()) throw new Error(t("recover.pending"));
  }

  /** Re-read permissions after UI waits without repeating a full repo scan. */
  private async recheckPolicy(st: SessionState, ctx: ExtensionContext): Promise<void> {
    if (!ctx.isProjectTrusted()) throw new Error(t("safe.untrusted"));
    if (!st.enabled || st.closing) throw new Error(t("common.disabled"));
    const scope = st.scope!;
    await checkScope(scope);
    const current = await resolveStorage(scope.workspaceRoot, this.configDirName, { trusted: true });
    const epoch = await this.policy(current);
    if (current.stateDir !== st.store!.stateDir || !await isFeatureEnabled(current) || st.modePaused ||
        (!st.sessionMode && (current.settings.mode !== st.defaultMode || epoch !== st.modeEpoch)) ||
        (st.sessionMode ?? current.settings.mode) !== st.settings.mode || current.settings.treeRestore !== st.settings.treeRestore ||
        current.settings.conversationRestore !== st.settings.conversationRestore || current.settings.fileRestore !== st.settings.fileRestore ||
        current.settings.protectUserChanges !== st.settings.protectUserChanges || current.settings.undoDefault !== st.settings.undoDefault ||
        JSON.stringify(current.settings.projects) !== JSON.stringify(st.settings.projects) ||
        current.settings.gitActions !== st.settings.gitActions) throw new Error(t("safe.scopeChanged"));
    if (scope.rootFiles?.length) {
      // A running session must not keep restore authority after a root filename is revoked.
      for (const name of scope.rootFiles) {
        if (!current.settings.rootFiles.includes(name)) throw new Error(t("safe.scopeChanged"));
        await checkRootFile(scope, name);
      }
    }
  }

  onSessionBeforeTree = async (event: SessionBeforeTreeEvent, ctx: ExtensionContext): Promise<{ cancel: true } | undefined> => {
    const st = this.state(ctx), serial = ++st.navEpoch;
    st.nav = null; // before/after are not paired when another handler cancels
    if (st.closing || !st.ready || !st.enabled || !st.scope) return;
    if (!st.ownNav) {
      try { await this.refreshMode(st, ctx); }
      catch (error) { this.warn(ctx, (error as Error).message); return; }
    }
    if (!this.singleTreeWriter(st, true)) return;
    const old = event.preparation.oldLeafId, id = event.preparation.targetId;
    if (st.ownNav) return st.ownNav.old === old && st.ownNav.targetId === id ? undefined : { cancel: true };
    await this.settlePending();
    const target = treeTarget(ctx, id);
    if (!target || ctx.sessionManager.getLeafId() !== old || st.capture?.active) return;
    const steps = this.nativePlan(st, ctx, old, target.leaf);
    if (!steps) { this.warn(ctx, t("safe.treeMismatch")); return; }
    if (!planHasFiles(steps)) return;
    if (st.alignment.pending) {
      const report = await st.alignment.inspect(st, branchIds(branchAt(ctx, old)), st.scope, st.git!);
      if (requiresReview(report)) { this.warn(ctx, t("tree.notFollowed", { conflicts: alignmentSummary(report) })); return; }
    }
    const L = undoLabels();
    if (ctx.mode === "tui") {
      const gitRounds = new Set(steps.filter((s) => st.turns.find((tp) => tp.id === s.turnId)?.projects.some(projectTurnHasGitChanges)).map((s) => s.seq)).size;
      const title = t("tree.title", { note: gitRounds ? t("tree.titleNote", { n: gitRounds }) : "" });
      const choice = await selectChoice(ctx, title, [L.filesConv, L.conv, L.cancel]);
      if (!choice || choice === L.cancel) return { cancel: true };
      if (choice !== L.filesConv) return;
    }
    try {
      await assertIdleTargets(st.store!, st.scope, steps);
      await assertOwnership(st.store!, st.turns, steps);
    }
    catch (error) { this.warn(ctx, t("tree.notFollowed", { conflicts: (error as Error).message })); return; }
    if (!await this.approvePaths(st, ctx, steps)) return { cancel: true };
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
    // Navigation changes the conversation, not which file-only operations have landed.
    // Retire redo without appending an entry to the leaf other listeners are processing.
    if (st.redo.length) {
      st.redo = [];
      const marker = ctx.sessionManager.getEntries().findLast((e) => e.type === "custom" && e.customType === ANCHOR_REDO);
      if (marker && st.store && !st.closing) {
        try { await st.store.retireRedo(marker.id); }
        catch (error) { this.warn(ctx, (error as Error).message); return; }
      }
    }
    const markNavigation = () => {
      st.alignment.track(st, branchIds(branchAt(ctx, event.oldLeafId)), branchIds(branchAt(ctx, event.newLeafId)));
      this.updateStatus(ctx);
    };
    if (!nav || !st.enabled || !st.store || !st.scope || !this.singleTreeWriter(st, true)) {
      markNavigation();
      return;
    }
    const newLeaf = event.newLeafId;
    const matched = newLeaf === nav.target || (event.summaryEntry?.id === newLeaf && event.summaryEntry.parentId === nav.target);
    if (nav.signal?.aborted || nav.generation !== st.generation || nav.old !== event.oldLeafId || !matched || ctx.sessionManager.getLeafId() !== newLeaf) {
      markNavigation();
      this.warn(ctx, t("safe.treeMismatch")); return;
    }
    const pending = st.store.withWorkspaceWrite(async () => {
        if (st.closing || !st.enabled || nav.generation !== st.generation) throw new Error(t("safe.treeMismatch"));
        await this.assertWritable(st, ctx);
        const steps = this.nativePlan(st, ctx, nav.old, newLeaf);
        if (!steps || ctx.sessionManager.getLeafId() !== newLeaf || JSON.stringify(steps) !== JSON.stringify(nav.steps)) throw new Error(t("safe.treeMismatch"));
        if (st.alignment.pending) {
          const report = await st.alignment.inspect(st, branchIds(branchAt(ctx, nav.old)), st.scope!, st.git!);
          if (requiresReview(report)) throw new Error(alignmentSummary(report));
        }
        await assertOwnership(st.store!, st.turns, steps);
        const summary = await applySteps(steps, st.scope!, st.store!);
        notify(ctx, t("tree.followed", { summary: describeSummary(summary) }));
      });
    st.mutations.add(pending);
    try { await pending; }
    catch (error) { markNavigation(); this.warn(ctx, t("tree.restoreFailed", { msg: (error as Error).message })); }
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

  private async mutate(ctx: ExtensionCommandContext, action: (st: SessionState, submit: Submit) => Promise<void>, recover = false): Promise<void> {
    await ctx.waitForIdle();
    await this.settlePending();
    const st = this.state(ctx);
    if (!st.ready || !st.store || !st.scope) { this.warn(ctx, this.unavailableMessage(st)); return; }
    if (!st.enabled || st.closing) { this.warn(ctx, t("common.disabled")); return; }
    try { await this.refreshMode(st, ctx); }
    catch (error) { this.warn(ctx, (error as Error).message); return; }
    if (st.settings.mode === "readonly") { this.warn(ctx, t(st.modePaused ? "status.modePaused" : "safe.readonly")); return; }
    if (!ctx.isProjectTrusted()) { this.warn(ctx, t("safe.untrusted")); return; }
    if (st.planning || st.mutations.size || st.capture?.active) { this.warn(ctx, t("safe.restoreBusy")); return; }
    st.planning = true;
    const { modeRevision, generation, seq, navEpoch } = st;
    const tip = semanticLeaf(ctx);
    const validate = () => {
      if (st.modeRevision !== modeRevision || st.generation !== generation || st.seq !== seq || st.navEpoch !== navEpoch ||
          st.capture?.active || st.closing || semanticLeaf(ctx) !== tip) throw new Error(t("undo.unverified"));
    };
    // Prompts do not own the writer. A decision is valid only for the state that produced it.
    const submit: Submit = async execute => {
      validate();
      const p = st.store!.withWorkspaceWrite(async () => {
        await this.assertWritable(st, ctx, recover);
        validate();
        await execute();
      });
      st.mutations.add(p);
      try { await p; } finally { st.mutations.delete(p); }
    };
    try {
      await this.recheckPolicy(st, ctx);
      await action(st, submit);
    } catch (error) { this.warn(ctx, t("recover.failed", { msg: (error as Error).message })); }
    finally { st.planning = false; }
  }

  private risks(steps: PlanStep[], protect: boolean) {
    const mixed: string[] = [], unknown: string[] = [];
    const partial = steps.find((step) => step.coverage === "partial");
    for (const step of steps) for (const file of step.files) {
      const origin = changeOrigin(file);
      if (origin !== "tool-matched") (origin === "mixed" ? mixed : unknown).push(JSON.stringify(fileName(step.project.rel, file.path)));
    }
    const notes = [
      partial && t("safe.coverage", { seq: partial.seq }),
      mixed.length && t("safe.mixed", { paths: mixed.join("\n") }),
      mixed.length && protect && t("safe.mixedReview"),
      unknown.length && t("safe.unknown", { paths: unknown.join("\n") }),
    ];
    return { partial, mixed, unknown, note: notes.filter(Boolean).join("\n") };
  }

  /** The same policy gates undo, redo and native tree file sync, before any conversation move. */
  private async approvePaths(st: SessionState, ctx: ExtensionContext, steps: PlanStep[],
    options: { allowMixed?: boolean; selected?: boolean } = {}): Promise<boolean> {
    const { mode, protectUserChanges: protect } = st.settings;
    const { partial, mixed, unknown, note } = this.risks(steps, protect && mode === "review");
    if (options.allowMixed && (mode !== "review" || !mixed.length)) throw new Error(t("safe.flags"));
    if (protect && mixed.length && !(mode === "review" && options.allowMixed)) {
      this.warn(ctx, mode === "review" ? note : `${note}\n${t("safe.mixedBlocked")}`);
      return false;
    }
    // Review verifies the plan digest before writing. Direct mode requires an explicit
    // selection or interactive approval for a partially captured turn.
    const legacy = steps.some(step => !st.turns.find(t => t.id === step.turnId)?.activity);
    const unverified = steps.some(step => step.files.some(f => f.attribution === "unverified"));
    const needsConfirmation = legacy || unverified || (partial && !options.selected) || (protect && unknown.length > 0);
    if (mode === "review" || !needsConfirmation) return true;
    const names = partial || legacy ? steps.flatMap(step => step.files.map(f => JSON.stringify(fileName(step.project.rel, f.path)))) : [];
    const reason = [legacy && t("ownership.legacy"), note, ...names].filter(Boolean).join("\n");
    if (hasUI(ctx) && await confirmAction(ctx, t("safe.unknownConfirm"), reason)) return true;
    this.warn(ctx, reason);
    return false;
  }

  private unavailableMessage(st: SessionState): string {
    return t("common.unavailable", { reason: st.reason ?? t("common.notInitialized") });
  }

  private async selectGitActions(st: SessionState, ctx: ExtensionCommandContext, turn: TurnRecord,
    steps: PlanStep[], preserveSourceTip: boolean): Promise<GitSelection | undefined> {
    const deps: ActionDeps = { git: st.git!, store: st.store! };
    const uf = st.settings.untrackedFiles;
    const actions: ProjectAction[] = [], indexPlans: ProjectAction[] = [];
    for (const pt of turn.projects) {
      if (pt.project === ROOT_FILES_REL) continue;
      const project = projectByRel(st.scope!, pt.project);
      if (!project) return undefined;
      const step = steps.find((s) => s.project.rel === pt.project);
      const checkout = await planCheckoutBefore(deps, project, pt, step, uf, preserveSourceTip);
      const candidates = preserveSourceTip ? [checkout] : [planUndoCommit(deps, project, pt), checkout];
      for (const plan of candidates) {
        if (!plan.applicable) continue;
        if (!plan.ok) {
          this.warn(ctx, t("undo.skipAction", { title: actionTitle(plan.kind), msg: plan.message }));
          return undefined;
        }
        actions.push({ project, plan });
      }
      const indexPlan = preserveSourceTip ? undefined : await planRestoreIndex(deps, project, pt);
      if (indexPlan?.applicable) {
        if (!indexPlan.ok) {
          this.warn(ctx, t("undo.skipIndex", { msg: indexPlan.message }));
          return undefined;
        }
        indexPlans.push({ project, plan: indexPlan });
      }
    }

    if (preserveSourceTip && actions.length !== 1) return undefined;
    for (const { plan } of [...actions, ...indexPlans]) {
      const warn = plan.warning ? t("undo.confirmWarn", { warning: plan.warning }) : "";
      if (!(await confirmAction(ctx, actionTitle(plan.kind), t("undo.confirm", { msg: plan.message, cmd: plan.cmd, warn })))) return undefined;
      if (plan.warning && !(await confirmAction(ctx, t("undo.confirmAgain"), plan.warning))) return undefined;
    }

    return { actions, indexPlans };
  }

  private async runGitActions(st: SessionState, ctx: ExtensionCommandContext, turn: TurnRecord, steps: PlanStep[],
    beforeWrite: () => Promise<boolean>, preserveSourceTip: boolean, { actions, indexPlans }: GitSelection): Promise<boolean> {
    const deps: ActionDeps = { git: st.git!, store: st.store! };
    const uf = st.settings.untrackedFiles;
    const relevantProjects = preserveSourceTip ? actions.map(({ project }) => project) : st.scope!.projects.filter((p) => p.rel !== ROOT_FILES_REL);
    const rescue = await rescueSnapshot(deps, relevantProjects, uf);
    if (rescue) notify(ctx, t("undo.rescue", { dir: rescue.dir, n: rescue.files }));
    for (const { plan } of [...actions, ...indexPlans]) {
      const issue = await plan.preflight();
      if (issue) { this.warn(ctx, issue); return false; }
    }
    await preflightSteps([...steps, ...preTurnDirtySteps(turn, st.scope!)], st.scope!, st.store!);
    if (!(await beforeWrite())) return false;
    const conflicts = await checkSteps([...steps, ...preTurnDirtySteps(turn, st.scope!)], st.scope!);
    if (conflicts.length) throw new Error(describeConflicts(conflicts));
    for (const { plan } of actions) {
      const result = await plan.run();
      if (result.status === "done" && plan.kind === "checkout") {
        await st.store!.recordFileActivity(steps.flatMap(s => s.files.map(f => path.resolve(s.project.root, f.path))));
      }
      notify(ctx, `${actionTitle(result.kind)}：${result.message}`, result.status === "done" ? "info" : "warning");
      if (result.status !== "done") {
        this.warn(ctx, t("undo.gitFailed"));
        return false;
      }
    }
    return true;
  }

  private async activityNotice(st: SessionState, steps: PlanStep[]): Promise<string> {
    try {
      await assertIdleTargets(st.store!, st.scope!, steps);
      await assertOwnership(st.store!, st.turns, steps);
      return "";
    }
    catch (error) { return (error as Error).message; }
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
      const branch = ctx.sessionManager.getBranch();
      const turn = undoTarget(st, branchIds(branch), true, flags);
      if (!turn) {
        notify(ctx, t("undo.nothing"));
        return;
      }
      const source = earlierUndoSource(st, turn, branch, semanticLeaf(ctx));
      const steps = stepsForTurn(turn, "undo", st.scope);
      const preview = await previewSteps(steps, st.scope, st.store);
      const report = await st.alignment.inspect(st, branchIds(branch), st.scope, st.git!);
      notify(ctx, t("undo.preview", {
        digest: reviewDigest(st, preview.digest, source),
        lines: [ownershipSummary([turn]), await this.activityNotice(st, steps), requiresReview(report) && alignmentSummary(report),
          turn.projects.some(p => p.files.some(f => f.divergentBase)) && t("alignment.base"),
          source && earlierNotice(source, turn), ...preview.lines, this.risks(steps, st.settings.protectUserChanges).note].filter(Boolean).join("\n"),
        untracked: turn.projects.find((project) => project.files.length)?.untrackedFiles ?? "unknown",
      }));
    } catch (error) {
      this.warn(ctx, t("undo.previewFailed", { msg: (error as Error).message }));
    }
  };

  private async approveEarlierUndo(st: SessionState, ctx: ExtensionCommandContext, source: TurnRecord | Observation,
    target: TurnRecord): Promise<boolean> {
    const notice = earlierNotice(source, target);
    if (!hasUI(ctx) || ctx.mode === "print") {
      this.warn(ctx, notice + "\n" + t("undo.needChoice"));
      return false;
    }
    const view = t("undo.viewEarlier", { seq: target.seq });
    const approve = t("undo.approveEarlier", { seq: target.seq });
    const title = [notice, turnPrompt(target), describeTurn(target)].filter(Boolean).join(" · ");
    const choice = await selectChoice(ctx, title, [undoLabels().cancel, view, approve]);
    if (choice === view) await this.showTurnDiff(ctx, st, target);
    return choice === approve;
  }

  private cmdUndo = (args: string, ctx: ExtensionCommandContext): Promise<void> =>
    parseFlags(args).dryRun ? this.previewUndo(args, ctx) : this.mutate(ctx, async (st, submit) => {
    const branch = ctx.sessionManager.getBranch();
    const ids = branchIds(branch);
    const { generation, navEpoch } = st;
    const flags = parseFlags(args);
    if (!flags.valid || (flags.apply && st.settings.mode !== "review")) throw new Error(t("safe.flags"));
    if (st.settings.mode === "review" && (!flags.filesOnly || !flags.apply)) throw new Error(t("safe.applyRequired"));
    const s = st.settings;
    const leaf = semanticLeaf(ctx);
    const owner = this.singleTreeWriter(st);
    const observation = st.observations.find((o) => o.finalLeafId === leaf && o.conversation && ids.has(o.userEntryId));
    const current = st.turns.find((tp) => tp.finalLeafId === leaf && tp.anchorVersion === 2 && ids.has(tp.userEntryId));
    const fallback = { ask: ctx.mode === "tui" ? undefined : "files", files: "files", conversation: "conv", both: "files+conv" } as const;
    const requested = flags.request ?? fallback[s.undoDefault];
    // An exact conversation target is independent of file history, including pure Q&A.
    const conversation = observation ? conversationRecord(observation, st.sessionId) : current;
    const candidate = requested === "conv" || (!requested && owner && observation)
      ? conversation : undoTarget(st, ids, requested === "files", flags);
    if (!candidate) { notify(ctx, t("undo.nothing")); return; }
    let turn: TurnRecord = candidate;
    const source = requested?.includes("conv") ? undefined : earlierUndoSource(st, turn, branch, leaf);
    const canConv = owner && turn.canUndoConversation === true && leaf === turn.finalLeafId;
    const hasGit = canConv && !!turn.activity && s.gitActions && turn.projects.some(projectTurnHasGitChanges);
    const original = st.turns.find(t => t.id === turn.id) ?? turn;
    const partial = restricted(original) || st.undone.has(turn.id) || turn.coverage === "partial";
    let selected = !!(flags.safeOnly || flags.path || flags.project);
    let mode: UndoMode;
    if (!requested && !source) {
      const L = undoLabels(), safe = t("undo.matched"), view = t("undo.showDiff");
      const files = turn.projects.flatMap((p) => p.files);
      const matched = files.filter((f) => changeOrigin(f) === "tool-matched").length;
      const mixed = files.filter((f) => changeOrigin(f) === "mixed").length;
      const unknown = files.length - matched - mixed;
      const canRestore = s.fileRestore && !(s.protectUserChanges && mixed);
      const options = [...(canConv && canRestore && !partial && files.length ? [L.filesConv] : []),
        ...(canConv ? [L.conv] : []),
        ...(matched && s.fileRestore && (mixed || unknown || partial) ? [safe] : []),
        ...(files.length && canRestore ? [L.files] : []),
        ...(hasGit && canRestore && !partial ? [L.filesConvGit] : [])];
      if (!options.length && !files.length) { this.warn(ctx, t("safe.owner")); return; }
      if (files.length) options.push(view);
      const desc = observation
        ? observation.status === "empty" ? t("undo.empty") : t(observation.status === "external" ? "ownership.external" : "safe.gap", { seq: observation.seq })
        : [describeTurn(turn), ownershipSummary([original]), t("undo.origins", { matched, mixed, unknown }),
          turn.coverage === "partial" && t("safe.coverage", { seq: turn.seq })].filter(Boolean).join(" · ");
      const choice = await selectChoice(ctx, t("undo.title", { seq: turn.seq, prompt: turnPrompt(turn), desc }), [...options, L.cancel]);
      if (!choice || !options.includes(choice)) return;
      if (choice === view) return this.showTurnDiff(ctx, st, turn);
      if (choice === safe) { turn = matchedSubset(turn); selected = true; mode = "files"; }
      else mode = choice === L.conv ? "conv" : choice === L.files ? "files" : choice === L.filesConvGit ? "files+conv+git" : "files+conv";
    } else mode = requested ?? "files";
    if (mode.includes("files") && !s.fileRestore) throw new Error(t("safe.filesOff"));
    if (partial && mode.includes("files+conv")) throw new Error(t("safe.selection"));
    if (mode.includes("conv") && !canConv) { this.warn(ctx, t("safe.owner")); return; }
    if (mode === "files+conv+git" && (!hasGit || !hasUI(ctx))) { this.warn(ctx, t("safe.gitDisabled")); return; }
    const [onlyProject] = turn.projects;
    const preserveSourceTip = mode === "files+conv+git" && turn.projects.length === 1 && onlyProject.project !== ROOT_FILES_REL &&
      onlyProject.headBefore.ref !== onlyProject.headAfter.ref && onlyProject.commitsCreated > 0;
    const steps = mode.includes("files") ? stepsForTurn(turn, "undo", st.scope!) : [];
    const protectedSteps = mode === "files+conv+git" ? preTurnDirtySteps(turn, st.scope!) : [];
    if (st.settings.mode === "review") {
      const preview = await previewSteps(steps, st.scope!, st.store!);
      if (reviewDigest(st, preview.digest, source) !== flags.apply) throw new Error(t("safe.planChanged"));
    }
    await assertIdleTargets(st.store!, st.scope!, [...steps, ...protectedSteps], mode === "files+conv+git");
    if (source && !await this.approveEarlierUndo(st, ctx, source, turn)) return;
    await assertOwnership(st.store!, st.turns, [...steps, ...protectedSteps]);
    if (!await this.approvePaths(st, ctx, steps, { selected, allowMixed: flags.allowMixed })) return;
    const alignment = await this.approveAlignment(st, ctx, turn, mode);
    if (!alignment) return;
    const git = mode === "files+conv+git";
    const prepared = git ? await this.selectGitActions(st, ctx, turn, steps, preserveSourceTip) : undefined;
    if (git && !prepared) return;
    const checkTip = () => {
      if (st.closing || st.generation !== generation || st.navEpoch !== navEpoch || st.capture?.active || semanticLeaf(ctx) !== leaf) {
        throw new Error(t("undo.unverified"));
      }
    };
    let moved = false, completed = false;
    const move = async () => {
      // A confirmation dialog may have been open while permissions or scope changed.
      await this.recheckPolicy(st, ctx);
      checkTip();
      if (!mode.includes("conv")) return true;
      if (semanticLeaf(ctx) !== turn.finalLeafId) return false;
      // Selecting the verified user entry moves to its actual parent (including null).
      moved = await this.navigate(st, ctx, turn.userEntryId);
      if (!moved) this.warn(ctx, t("safe.navCancelled"));
      return moved;
    };
    const commit = async () => {
      const switched = mode === "files+conv+git" && turn.projects.some((p) => p.headBefore.ref !== p.headAfter.ref);
      if (switched) st.redo = []; // Do not replay another branch's files on the restored branch.
      else {
        if (mode === "files") markFiles(st, turn, true);
        const paths = mode === "files" && (partial || selected) ? pathsOf(turn) : undefined;
        st.redo.push({ turnId: turn.id, mode, originLeaf: semanticLeaf(ctx), ...(paths ? { paths } : {}) });
      }
      await this.persistRedo(st);
    };
    const execute = async (): Promise<boolean> => {
      if (prepared) {
        if (!await this.runGitActions(st, ctx, turn, steps, move, preserveSourceTip, prepared)) return false;
        if (preserveSourceTip) return true;
      } else if (!(await move())) return false;
      if (mode.includes("files") && steps.length) {
        const summary = await applySteps(steps, st.scope!, st.store!, {
          allowAlreadyWritten: mode === "files+conv+git", compensateOnFailure: st.settings.mode === "review" && mode === "files",
          commitFiles: mode === "files" ? commit : undefined,
          beforeJournal: mode === "files" ? checkTip : undefined,
        });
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
    const apply = async () => {
      checkTip();
      await this.validatePlan(st, ids, steps, protectedSteps, git, alignment, flags.apply, source);
      const ran = git ? await withGitCompound(st.store!, turn.id, execute) : await execute();
      if (!ran) return;
      if (mode !== "files") await commit();
      if (mode === "conv") st.alignment.track(st, ids, branchIds(ctx.sessionManager.getBranch()));
      completed = true;
      if (moved) ctx.ui.setEditorText(turn.prompt);
      this.updateStatus(ctx);
      if (mode !== "files+conv+git") this.suggestGitCommands(ctx, turn, mode);
    };
    try { await submit(apply); }
    finally { if (moved && !completed) this.warn(ctx, t("safe.partial")); }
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
      if (!flags.valid || !flags.dryRun || flags.safeOnly || flags.path || flags.project) throw new Error(t("safe.flags"));
      if (!ctx.isProjectTrusted()) throw new Error(t("safe.untrusted"));
      const item = st.redo.at(-1);
      if (!item) { notify(ctx, t("redo.nothing")); return; }
      if (item.originLeaf !== semanticLeaf(ctx)) throw new Error(t("safe.redoOrigin"));
      const turn = redoTurn(st, item);
      if (!turn || turn.anchorVersion !== 2 || !turnHasChanges(turn) || item.mode !== "files") throw new Error(t("safe.previewFilesOnly"));
      const steps = stepsForTurn(turn, "redo", st.scope);
      const preview = await previewSteps(steps, st.scope, st.store);
      const report = await st.alignment.inspect(st, branchIds(ctx.sessionManager.getBranch()), st.scope, st.git!);
      notify(ctx, t("undo.preview", {
        digest: reviewDigest(st, preview.digest),
        lines: [ownershipSummary([turn]), await this.activityNotice(st, steps), requiresReview(report) && alignmentSummary(report),
          turn.projects.some(p => p.files.some(f => f.divergentBase)) && t("alignment.base"), ...preview.lines, this.risks(steps, st.settings.protectUserChanges).note].filter(Boolean).join("\n"),
        untracked: turn.projects.find((project) => project.files.length)?.untrackedFiles ?? "unknown",
      }));
    } catch (error) {
      this.warn(ctx, t("undo.previewFailed", { msg: (error as Error).message }));
    }
  };

  private cmdRedo = (args: string, ctx: ExtensionCommandContext): Promise<void> =>
    parseFlags(args).dryRun ? this.previewRedo(args, ctx) : this.mutate(ctx, async (st, submit) => {
    const flags = parseFlags(args);
    if (!flags.valid || flags.git || flags.safeOnly || flags.path || flags.project || (flags.apply && st.settings.mode !== "review")) throw new Error(t("safe.flags"));
    const item = st.redo.at(-1);
    if (!item) { notify(ctx, t("redo.nothing")); return; }
    if (flags.request && flags.request !== item.mode) throw new Error(t("safe.flags"));
    if (item.mode.includes("files") && !st.settings.fileRestore) throw new Error(t("safe.filesOff"));
    const epoch = st.navEpoch;
    const checkTip = () => {
      if (st.closing || st.capture?.active || st.navEpoch !== epoch || st.redo.at(-1) !== item || item.originLeaf !== semanticLeaf(ctx)) {
        throw new Error(t("safe.redoOrigin"));
      }
    };
    checkTip();
    const turn = redoTurn(st, item);
    if (!turn || turn.anchorVersion !== 2 || (item.mode.includes("files") && !turnHasChanges(turn))) { this.warn(ctx, t("redo.turnMissing")); return; }
    const withConv = item.mode.includes("conv");
    if (withConv && !this.singleTreeWriter(st)) { this.warn(ctx, t("safe.owner")); return; }
    const steps = item.mode.includes("files") ? stepsForTurn(turn, "redo", st.scope!) : [];
    await assertIdleTargets(st.store!, st.scope!, steps);
    if (!await this.approvePaths(st, ctx, steps, { selected: !!item.paths, allowMixed: flags.allowMixed })) return;
    if (st.settings.mode === "review") {
      if (item.mode !== "files" || !flags.filesOnly || !flags.apply) throw new Error(t("safe.applyRequired"));
      const preview = await previewSteps(steps, st.scope!, st.store!);
      if (reviewDigest(st, preview.digest) !== flags.apply) throw new Error(t("safe.planChanged"));
    }
    const ids = branchIds(ctx.sessionManager.getBranch());
    const alignment = await this.approveAlignment(st, ctx, turn, item.mode);
    if (!alignment) return;
    let moved = false, completed = false;
    const apply = async () => {
      await this.validatePlan(st, ids, steps, [], false, alignment, flags.apply);
      await this.recheckPolicy(st, ctx);
      checkTip();
      if (withConv) {
        if (treeTarget(ctx, turn.finalLeafId)?.leaf !== turn.finalLeafId) throw new Error(t("safe.treeMismatch"));
        moved = await this.navigate(st, ctx, turn.finalLeafId);
        if (!moved) { this.warn(ctx, t("safe.navCancelled")); return; }
      }
      const commit = async () => {
        if (item.mode === "files") markFiles(st, turn, false);
        st.redo.pop();
        await this.persistRedo(st);
      };
      if (steps.length) {
        const summary = await applySteps(steps, st.scope!, st.store!, {
          compensateOnFailure: st.settings.mode === "review" && item.mode === "files",
          commitFiles: item.mode === "files" ? commit : undefined,
          beforeJournal: item.mode === "files" ? checkTip : undefined,
        });
        notify(ctx, t("redo.files", { summary: describeSummary(summary) }));
      }
      if (item.mode !== "files") await commit();
      if (item.mode === "conv") st.alignment.track(st, ids, branchIds(ctx.sessionManager.getBranch()));
      completed = true;
      this.updateStatus(ctx);
    };
    try { await submit(apply); }
    finally { if (moved && !completed) this.warn(ctx, t("safe.partial")); }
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
    const ids = branchIds(ctx.sessionManager.getBranch());
    const external = st.observations.find(o => o.status === "external" && o.finalLeafId === semanticLeaf(ctx));
    if (external && !raw) { notify(ctx, t("ownership.external", { seq: external.seq })); return; }
    let turn: TurnRecord | undefined;
    try {
      if (raw === "--undo") {
        turn = undoTarget(st, ids, true, parseFlags(""));
        if (!turn) { notify(ctx, t("undo.nothing")); return; }
        turn = { ...turn, projects: turn.projects.map((p) => ({ ...p, files: p.files.map((f) => ({
          ...f, before: f.after, after: f.before, beforeType: f.afterType, afterType: f.beforeType, modeBefore: f.modeAfter, modeAfter: f.modeBefore,
        })) })) };
      } else if (raw === "--redo") {
        const item = st.redo.at(-1);
        if (item && item.originLeaf === semanticLeaf(ctx) && item.mode.includes("files")) turn = redoTurn(st, item);
        if (!turn?.projects.some((p) => p.files.length)) { notify(ctx, t("diff.none")); return; }
      } else {
        const n = raw === "" ? 1 : Number(raw);
        if (!Number.isSafeInteger(n) || n < 1) { notify(ctx, t("diff.usage"), "warning"); return; }
        const turns = appliedTurns(st.turns, ids).filter((tp) => tp.projects.some((p) => p.files.length > 0));
        turn = turns[turns.length - n];
        if (!turn) { notify(ctx, turns.length === 0 ? t("diff.none") : t("diff.only", { n: turns.length })); return; }
      }
    } catch (error) { this.warn(ctx, (error as Error).message); return; }
    await this.showTurnDiff(ctx, st, turn);
  };

  private async showTurnDiff(ctx: ExtensionCommandContext, st: SessionState, turn: TurnRecord): Promise<void> {
    if (!st.store || !st.git) return;
    const diff = await summarizeTurn(st.store, st.git, turn);
    const header = [t("diff.title", { seq: turn.seq, prompt: turnPrompt(turn, 60) }),
      ownershipSummary([turn]), st.alignment.needsCheck && t("alignment.pending"),
      turn.projects.some(p => p.files.some(f => f.divergentBase)) && t("alignment.base"),
      turn.coverage === "partial" && t("safe.coverage", { seq: turn.seq })].filter(Boolean).join("\n");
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
  }

  private cmdRecover = (ctx: ExtensionCommandContext): Promise<void> => this.mutate(ctx, (st, submit) => submit(async () => {
    let committed = false;
    const summary = await recoverJournal(st.store!, st.scope!, async (journal) => {
      const effect = journal.fileTurn!;
      const turn = st.turns.find((tp) => tp.id === effect.id);
      if (turn) {
        const names = new Set(journal.ops.map((op) => fileName(op.project, op.path)));
        markFiles(st, subset(turn, (path) => names.has(path)), effect.kind === "undo");
      }
      st.redo = [];
      await this.persistRedo(st);
      committed = true;
    });
    if (summary && !committed) {
      // A compensated or older transaction cannot safely reconstruct redo intent.
      st.redo = [];
      await this.persistRedo(st);
    }
    notify(ctx, summary ? t("recover.done", { summary: describeSummary(summary) }) : t("recover.none"));
  }), true);

  private async checkAlignment(st: SessionState, ctx: ExtensionCommandContext): Promise<void> {
    await ctx.waitForIdle();
    await this.settlePending();
    if (!ctx.isProjectTrusted()) throw new Error(t("safe.untrusted"));
    if (st.mutations.size || st.capture?.active) throw new Error(t("alignment.busy"));
    const leaf = semanticLeaf(ctx), epoch = st.navEpoch;
    const report = await st.alignment.inspect(st, branchIds(ctx.sessionManager.getBranch()), st.scope!, st.git!, true);
    const journal = await st.store!.readJournal();
    const peers = await st.store!.fileActivity(report.checkedPaths);
    const ids = branchIds(ctx.sessionManager.getBranch());
    let notice = "";
    try {
      const next = undoTarget(st, ids, true, parseFlags("--files-only"));
      if (next) await assertOwnership(st.store!, st.turns, stepsForTurn(next, "undo", st.scope!));
    } catch (error) { notice = (error as Error).message; }
    if (leaf !== semanticLeaf(ctx) || epoch !== st.navEpoch || st.mutations.size || st.capture?.active) throw new Error(t("alignment.busy"));
    if (!journal && !peers.conflicts.length) st.alignment.inspected(report);
    const external = st.observations.filter(o => ids.has(o.finalLeafId)).reduce((n, o) => n + (o.excluded ?? 0), 0);
    notify(ctx, [t("settings.effectiveMode", { mode: st.settings.mode }), alignmentSummary(report),
      ownershipSummary(appliedTurns(st.turns, ids), external), notice,
      t("activity.count", { n: peers.sessions }), peers.conflicts.length && t("activity.conflict", { n: peers.conflicts.length }),
      journal && t("recover.pending")].filter(Boolean).join("\n"));
    this.updateStatus(ctx);
  }

  /** A selected file plan is not consent to combine two different branch states. */
  private async approveAlignment(st: SessionState, ctx: ExtensionCommandContext, turn: TurnRecord, mode: UndoMode): Promise<string[] | undefined> {
    if (!mode.includes("files")) return [];
    const divergent = turn.projects.some(p => p.files.some(f => f.divergentBase));
    if (!st.alignment.pending && !divergent) return [];
    const ids = branchIds(ctx.sessionManager.getBranch());
    const report = await st.alignment.inspect(st, ids, st.scope!, st.git!);
    if (report.incomplete || report.unknown.length) throw new Error(alignmentSummary(report));
    if (!report.changed.length && !divergent) return [];
    const note = [divergent && t("alignment.base"), report.changed.length && t("alignment.mixed"),
      alignmentSummary(report)].filter(Boolean).join("\n");
    if (mode !== "files" || !hasUI(ctx) || ctx.mode === "print") {
      this.warn(ctx, note + "\n" + t("alignment.choice"));
      return undefined;
    }
    const approve = t("alignment.approve", { seq: turn.seq });
    if (await selectChoice(ctx, note.replaceAll("\n", " · "), [undoLabels().cancel, approve]) !== approve) return undefined;
    return report.changed;
  }

  private async validatePlan(st: SessionState, ids: Set<string>, steps: PlanStep[], protectedSteps: PlanStep[],
    git: boolean, approvedChanges: string[], digest?: string, source?: TurnRecord | Observation): Promise<void> {
    if (!steps.length && !git) return;
    const plan = [...steps, ...protectedSteps];
    await assertIdleTargets(st.store!, st.scope!, plan, git);
    await assertOwnership(st.store!, st.turns, plan);
    // Compound Git plans first verify the index and HEAD, then preflight every file in runGitActions.
    if (digest) {
      const fresh = await previewSteps(steps, st.scope!, st.store!);
      if (reviewDigest(st, fresh.digest, source) !== digest) throw new Error(t("safe.planChanged"));
    } else if (!git) await preflightSteps(plan, st.scope!, st.store!);
    const current = await st.alignment.inspect(st, ids, st.scope!, st.git!);
    if (current.incomplete || current.unknown.length || JSON.stringify(current.changed) !== JSON.stringify(approvedChanges)) {
      throw new Error(t("safe.planChanged"));
    }
  }

  private cmdWorkspaceHistory = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    const st = this.state(ctx);
    if (!st.ready || !st.storage) {
      notify(ctx, t("status.unavailable", { reason: st.reason ?? t("common.notInitialized") }), "warning");
      return;
    }
    const parts = args.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const sub = parts[0] ?? "";
    if (sub === "check" || sub === "settings" || sub === "status" || !sub) {
      await this.checkRecording(st, ctx);
      try { await this.refreshMode(st, ctx); }
      catch (error) { this.warn(ctx, (error as Error).message); return; }
    }
    if (sub === "check" && parts.length === 1) {
      try { await this.checkAlignment(st, ctx); }
      catch (error) { this.warn(ctx, (error as Error).message); }
      return;
    }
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
    const peers = await st.store!.fileActivity([]).catch(() => undefined);
    const lines = [
      t("status.line1", { state: st.enabled ? t("status.on") : t("status.off"), gitActions: st.settings.gitActions ? "" : t("status.gitActionsOff") }),
      t("status.policy", { mode: st.settings.mode, name: modeName(st.settings.mode), untracked: st.settings.untrackedFiles }),
      t("status.modes", { mode: st.defaultMode, source: st.sessionMode ?? t("settings.inherited") }),
      peers ? t("activity.count", { n: peers.sessions }) : t("activity.unknown"),
      ...(st.modePaused ? [t("status.modePaused")] : []),
      ...(st.alignment.needsCheck ? [t("alignment.pending")] : []),
      st.scope
        ? st.scope.kind === "none" ? t("status.scopeNone") : t("status.scope", { kind: st.scope.kind === "repo" ? t("scope.repoKind") : t("scope.gitKind"), root: st.scope.workspaceRoot, n: st.scope.projects.filter((p) => p.rel !== ROOT_FILES_REL).length, list: st.scope.projects.filter((p) => p.rel !== ROOT_FILES_REL).map((p) => p.rel).join(", ") })
        : t("status.scopeNone"),
      t("status.storage", { dir: st.storage.stateDir }),
      t("status.quota", { used: stateBytes < 0 ? "unknown" : formatBytes(stateBytes), max: formatBytes(st.settings.maxStateBytes) }),
      t("status.language", { lang: langName(getLang()) }),
      t("safe.scope", { tree: this.singleTreeWriter(st, true) ? "on" : "off", files: st.scope?.rootFiles?.join(", ") || "—" }),
      t("status.branch", { n: turns.length, last: last ? t("status.last", { n: last.projects.reduce((acc, p) => acc + p.files.length, 0), git: last.projects.some(projectTurnHasGitChanges) ? t("status.lastGit") : "" }) : "" }),
    ];
    if (st.lastWarning) lines.push(t("safe.lastWarning", { msg: truncateText(st.lastWarning, 300) }));
    if (st.scope?.skipped.length) lines.push(t("status.skipped", { list: st.scope.skipped.join(", ") }));
    notify(ctx, lines.join("\n"));
  };

  /** Update the live recording switch. Disabling it cancels any active capture before saving the flag. */
  private async changeEnabled(st: SessionState, ctx: ExtensionCommandContext, enabled: boolean): Promise<void> {
    if (!ctx.isProjectTrusted()) throw new Error(t("safe.untrusted"));
    if (st.closing || st.mutations.size || st.changingRecording) throw new Error(t("safe.policyBusy"));
    st.changingRecording = true;
    ++st.generation; ++st.navEpoch; st.nav = null;
    if (!enabled) { st.enabled = false; st.pending = null; st.capture?.cancel(); }
    try {
      await st.store!.withWorkspaceWrite(() => setEnabledFlag(st.storage!, enabled));
      st.enabled = enabled;
    } catch (error) { throw new Error(t("safe.configFailed", { msg: (error as Error).message })); }
    finally { st.changingRecording = false; }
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

  /** A temporary grant is local. Only edits to shared policy need workspace admission. */
  private async changeMode(st: SessionState, ctx: ExtensionCommandContext, mode: OperationMode | undefined,
    confirmedDirect: boolean, inherited?: OperationMode, session = false): Promise<void> {
    await st.modeMutex.run(async () => {
      const apply = async () => {
        if (!ctx.isProjectTrusted()) throw new Error(t("safe.untrusted"));
        const project = await this.projectSettings(st);
        const policy = await readModePolicy(st.storage!.configPath);
        const fallback = session ? policy.mode ?? project.mode : project.mode;
        const effective = mode ?? fallback;
        if ((!mode && (inherited !== fallback || policy.epoch !== st.modeEpoch)) || (effective === "direct" && !confirmedDirect)) {
          throw new Error(t("safe.scopeChanged"));
        }
        if (st.closing || st.mutations.size) throw new Error(t("safe.policyBusy"));
        if (session) {
          st.defaultMode = fallback;
          st.modeEpoch = policy.epoch;
          st.sessionMode = mode;
        } else {
          st.modeEpoch = await setModeFlag(st.storage!, mode);
          st.defaultMode = effective;
        }
        st.modePaused = false;
        st.settings.mode = st.sessionMode ?? st.defaultMode;
        ++st.modeRevision;
        st.nav = null;
        ++st.navEpoch;
      };
      if (session) await apply();
      else {
        try { await st.store!.withWorkspaceWrite(apply); }
        catch (error) { throw new Error(t("safe.configFailed", { msg: (error as Error).message })); }
      }
      this.updateStatus(ctx);
    });
  }

  private async projectSettings(st: SessionState): Promise<Settings> {
    const current = await resolveStorage(st.scope!.workspaceRoot, this.configDirName, { trusted: true });
    if (current.stateDir !== st.store!.stateDir) throw new Error(t("safe.scopeChanged"));
    return { ...current.settings, ...this.policyOverrides };
  }

  private async changeOption(st: SessionState, ctx: ExtensionCommandContext, name: string, input: string | undefined): Promise<void> {
    if (st.closing || st.mutations.size || st.capture?.active) throw new Error(t("safe.policyBusy"));
    const { key, value } = parseOption(name, input);
    await st.store!.withWorkspaceWrite(async () => {
      if (!ctx.isProjectTrusted()) throw new Error(t("safe.untrusted"));
      const base = await this.projectSettings(st);
      const pending = { ...base, ...await readOptions(st.storage!.configPath), [key]: value ?? base[key] };
      if (key === "rootFiles" || key === "projects") {
        const scope = await resolveScope(ctx.cwd, st.git!);
        if (scope.workspaceRoot !== st.scope!.workspaceRoot) throw new Error(t("safe.scopeChanged"));
        if (scope.kind !== "repo" && (pending.rootFiles.length || pending.projects.length)) throw new Error(t("safe.scopeChanged"));
        await configureRootFiles(scope, scope.workspaceRoot, pending.rootFiles);
        await configureProjects(scope, pending.projects);
      }
      await setOption(st.storage!, key, value);
    });
  }

  private async settingsView(st: SessionState): Promise<SettingsView> {
    const flags = await readOptions(st.storage!.configPath);
    const project = await this.projectSettings(st);
    return {
      configPath: st.storage!.configPath,
      enabled: st.enabled, enabledFromFlag: (await readEnabledFlag(st.storage!.configPath)) !== undefined,
      language: getLang(), languageFromFlag: (await readLanguageFlag(st.storage!.configPath)) !== undefined,
      mode: st.settings.mode, modeFromFlag: (await readModePolicy(st.storage!.configPath)).mode !== undefined,
      workspaceMode: project.mode, defaultMode: st.defaultMode, sessionMode: st.sessionMode,
      file: optionRows(project, flags),
    };
  }

  private async cmdSettings(ctx: ExtensionCommandContext): Promise<void> {
    const st = this.state(ctx);
    if (!ctx.isProjectTrusted()) { this.warn(ctx, t("safe.untrusted")); return; }
    if (!st.ready || !st.storage || !st.store || !st.scope) {
      notify(ctx, t("status.unavailable", { reason: st.reason ?? t("common.notInitialized") }), "warning");
      return;
    }
    const model: SettingsModel = {
      view: () => this.settingsView(st),
      setEnabled: (value) => this.changeEnabled(st, ctx, value),
      setLanguage: (value) => this.changeLanguage(st, ctx, value),
      setMode: (value, confirmed, inherited) => this.changeMode(st, ctx, value, confirmed, inherited),
      setSessionMode: (value, confirmed, inherited) => this.changeMode(st, ctx, value, confirmed, inherited, true),
      setFile: (key, value) => this.changeOption(st, ctx, key, value),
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
      getArgumentCompletions: (prefix) => ["--files-only", "--conv-only", "--with-conversation", "--git", "--dry-run", "--apply=", "--path=", "--project=", "--safe-only", "--allow-mixed"].filter((f) => f.startsWith(prefix)).map((value) => ({ value, label: value })),
    });
    this.pi.registerCommand("redo", { description: t("cmd.redo"), handler: this.cmdRedo,
      getArgumentCompletions: (prefix) => ["--files-only", "--conv-only", "--with-conversation", "--dry-run", "--apply=", "--allow-mixed"].filter((f) => f.startsWith(prefix)).map((value) => ({ value, label: value })),
    });
    this.pi.registerCommand("diff", { description: t("cmd.diff"), handler: this.cmdDiff,
      getArgumentCompletions: (prefix) => ["--undo", "--redo"].filter((f) => f.startsWith(prefix)).map((value) => ({ value, label: value })),
    });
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
    this.pi.on("tool_result", async (event, ctx) => {
      if ((event.toolName !== "write" && event.toolName !== "edit") || typeof event.input?.path !== "string") return;
      const st = this.state(ctx);
      if (!st.capture?.active || !await this.checkRecording(st, ctx)) return;
      const absolute = path.resolve(ctx.cwd, event.input.path);
      if (!event.isError) {
        try { await st.activity.completed(st.store!, absolute); }
        catch (error) { this.warn(ctx, (error as Error).message); }
      }
      await st.capture.observeToolResult(absolute, {
        id: event.toolCallId, tool: event.toolName,
      }, event.isError);
    });
    this.pi.on("agent_settled", this.onAgentSettled);
    this.pi.on("session_before_tree", this.onSessionBeforeTree);
    this.pi.on("session_tree", this.onSessionTree);

    this.pi.registerCommand("workspace-history", {
      description: t("cmd.workspaceHistory"),
      handler: this.cmdWorkspaceHistory,
      getArgumentCompletions: (prefix) => ["status", "check", "recover", "undo", "redo", "diff", "settings"].filter((f) => f.startsWith(prefix)).map((value) => ({ value, label: value })),
    });
  }
}

function langName(lang: string): string {
  return t(`status.langName.${canonicalLang(lang) ?? "en"}`);
}

function modeName(mode: OperationMode): string {
  return t(`mode.name.${mode}`);
}


export function createExtension(pi: ExtensionAPI, configDirName: string): Runtime {
  const rt = new Runtime(pi, configDirName);
  rt.register();
  return rt;
}
