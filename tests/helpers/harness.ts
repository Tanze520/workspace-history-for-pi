import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { Runtime, type PiCtx, type PiLike } from "../../src/controller.ts";
import { DEFAULT_SETTINGS, readLanguageFlag } from "../../src/config.ts";
import { setLang } from "../../src/i18n.ts";
import type { RedoItem, Scope, TurnRecord } from "../../src/types.ts";
import type { Store } from "../../src/store.ts";
import type { GitRunner } from "../../src/git.ts";
import type { Capture } from "../../src/capture.ts";

export interface HarnessEntry {
  id: string;
  parentId?: string | null;
  type: string;
  message?: { role?: string; content?: unknown };
  customType?: string;
  data?: unknown;
}

export interface HarnessOptions {
  cwd: string;
  /** Host mode. Defaults to "tui" when hasUI is true and "print" otherwise. */
  mode?: string;
  hasUI?: boolean;
  /** Replies to ui.select in order. An empty queue simulates cancellation. */
  choices?: string[];
  /** Replies to ui.confirm in order. An empty queue accepts the prompt. */
  confirms?: boolean[];
  sessionId?: string;
  /** Override workspace settings for this harness instance. */
  settings?: Partial<typeof DEFAULT_SETTINGS>;
  otherCommands?: string[];
  trusted?: boolean;
  /** Set to false to omit the harness defaults for mode and untracked files. */
  useCompatibilityDefaults?: boolean;
}

export interface LogEntry {
  message: string;
  type: string;
}

export class Harness {
  readonly entries: HarnessEntry[] = [];
  leafId: string | null = null;
  readonly log: LogEntry[] = [];
  status: string | undefined;
  editorText: string | undefined;
  readonly hookReturns: Array<{ event: string; result: unknown }> = [];
  readonly commands = new Map<string, { description: string; handler: (args: string, ctx: PiCtx) => Promise<void> | void }>();
  readonly anchors: Array<{ type: string; data: unknown }> = [];
  private readonly handlers = new Map<string, (event: unknown, ctx: PiCtx) => unknown>();
  choices: string[];
  confirms: boolean[];
  readonly runtime: Runtime;
  readonly pi: PiLike;
  readonly ctx: PiCtx;
  readonly opts: HarnessOptions;

  constructor(opts: HarnessOptions) {
    setLang("zh"); // Start in Simplified Chinese for deterministic assertions.
    this.opts = opts;
    this.choices = [...(opts.choices ?? [])];
    this.confirms = [...(opts.confirms ?? [])];
    const hasUI = opts.hasUI ?? false;
    const sessionDir = path.join(opts.cwd, ".test-sessions");
    const harness = this;
    this.pi = {
      on(event: string, handler: (event: unknown, ctx: PiCtx) => unknown) {
        harness.handlers.set(event, handler as (event: unknown, ctx: PiCtx) => unknown);
      },
      registerCommand(name: string, def: { description: string; handler: (args: string, ctx: PiCtx) => Promise<void> | void }) {
        harness.commands.set(name, def);
      },
      // Emulate pi: when another extension owns the same base name, every duplicate gets a numeric suffix
      // (ours :2, theirs :1 or whatever was given), and getCommands() reports those invocation names.
      getCommands: () => {
        const others = opts.otherCommands ?? [];
        const base = (name: string) => name.replace(/:\d+$/, "");
        return [
          ...[...harness.commands.keys()].map((name) => ({ name: others.some((other) => base(other) === name) ? `${name}:2` : name, sourceInfo: { path: "test-extension" } })),
          ...others.map((name) => ({ name, sourceInfo: { path: "other-extension" } })),
        ];
      },
      appendEntry(customType: string, data: unknown) {
        harness.anchors.push({ type: customType, data });
        harness.addEntry({ type: "custom", customType, data });
        return undefined;
      },
    } as unknown as PiLike;
    this.ctx = {
      cwd: opts.cwd,
      mode: opts.mode ?? (hasUI ? "tui" : "print"),
      hasUI,
      sessionManager: {
        getSessionId: () => opts.sessionId ?? "test-session",
        getSessionDir: () => sessionDir,
        getBranch: (leafId?: string) => harness.branch(leafId ?? harness.leafId),
        getLeafId: () => harness.leafId,
        getEntry: (id: string) => harness.entries.find((e) => e.id === id),
        getEntries: () => [...harness.entries],
      },
      waitForIdle: async () => {},
      navigateTree: async (targetId: string) => {
        const e = harness.entries.find((x) => x.id === targetId);
        if (!e) throw new Error(`Unknown navigation target: ${targetId}`);
        const leaf = e.type === "custom_message" || (e.type === "message" && e.message?.role === "user") ? e.parentId ?? null : e.id;
        if (harness.leafId === targetId && leaf === targetId) return { cancelled: false };
        const prep = { preparation: { targetId, oldLeafId: harness.leafId }, signal: new AbortController().signal };
        const r = (await harness.fire("session_before_tree", prep)) as { cancel?: boolean } | undefined;
        if (r?.cancel) return { cancelled: true };
        harness.leafId = leaf;
        await harness.fire("session_tree", { newLeafId: leaf, oldLeafId: prep.preparation.oldLeafId });
        return { cancelled: false };
      },
      isProjectTrusted: () => opts.trusted !== false,
      ui: {
        notify: (message: string, type = "info") => {
          harness.log.push({ message, type });
        },
        setStatus: (_key: string, text: string | undefined) => {
          harness.status = text;
        },
        select: async (_title: string, options: string[]) => {
          const c = harness.choices.shift();
          return c !== undefined && options.includes(c) ? c : c !== undefined ? c : undefined;
        },
        confirm: async () => (harness.confirms.length ? harness.confirms.shift()! : true),
        setEditorText: (text: string) => {
          harness.editorText = text;
        },
        custom: async () => undefined,
      },
    } as unknown as PiCtx;
    // Legacy tests assume direct writes and all untracked files unless explicitly overridden.
    const policies = opts.useCompatibilityDefaults === false
      ? opts.settings
      : { mode: "direct" as const, untrackedFiles: "all" as const, ...opts.settings };
    this.runtime = new Runtime(this.pi, ".pi", policies);
    this.runtime.register();
    // Session headers are not entries in pi's tree. The first trigger has a null parent.
  }

  async start(): Promise<void> {
    await this.fire("session_start", { cwd: this.opts.cwd });
    const st = this.state();
    if (!st?.storage || (!st.settings.language && !await readLanguageFlag(st.storage.configPath))) setLang("zh");

  }

  async fire(event: string, ev: unknown): Promise<unknown> {
    const h = this.handlers.get(event);
    if (!h) throw new Error(`no handler for ${event}`);
    const result = await h(ev, this.ctx);
    this.hookReturns.push({ event, result });
    return result;
  }

  addEntry(e: Omit<HarnessEntry, "id" | "parentId"> & { id?: string; parentId?: string }): HarnessEntry {
    const entry: HarnessEntry = { id: e.id ?? `e${this.entries.length + 1}`, parentId: e.parentId ?? this.leafId, ...e };
    this.entries.push(entry);
    this.leafId = entry.id;
    return entry;
  }

  addUser(text: string): HarnessEntry {
    return this.addEntry({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
  }

  addAssistant(text = "ok"): HarnessEntry {
    return this.addEntry({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } });
  }

  branch(leafId: string | null): HarnessEntry[] {
    const out: HarnessEntry[] = [];
    let cur = this.entries.find((e) => e.id === leafId);
    while (cur) {
      out.unshift(cur);
      cur = cur.parentId ? this.entries.find((e) => e.id === cur!.parentId) : undefined;
    }
    return out;
  }

  /** Pi dispatches before_agent_start before appending the triggering message. */
  async runTurn(text: string, mutate?: () => Promise<void>): Promise<void> {
    await this.fire("before_agent_start", { type: "before_agent_start", messageType: "user", prompt: text, images: [] });
    this.addUser(text);
    await this.fire("message_start", { type: "message_start", message: { role: "assistant" } });
    await this.fire("tool_call", { type: "tool_call", toolName: "bash" });
    if (mutate) await mutate();
    this.addAssistant();
    await this.fire("agent_settled", { type: "agent_settled", aborted: false });
    await this.runtime.whenSettled(this.ctx);
  }

  async command(name: string, args = ""): Promise<void> {
    const cmd = this.commands.get(name);
    if (!cmd) throw new Error(`no command /${name}`);
    await cmd.handler(args, this.ctx);
  }

  /** Mounts a custom component the way the TUI host does: the factory runs first, rendering happens later. */
  mountCustom(): { component: () => unknown; text: (width?: number) => string; input: (data: string) => void; closed: () => number } {
    const state = { component: undefined as unknown as { render(width: number): string[]; handleInput(data: string): void }, closed: 0 };
    this.ctx.ui.custom = (async (factory: (tui: unknown, theme: unknown, keys: unknown, done: () => void) => typeof state.component) => {
      state.component = factory({ terminal: { rows: 24, columns: 80 }, requestRender() {} }, { fg: (_color: string, text: string) => text, bold: (text: string) => text }, {}, () => { state.closed++; });
      return undefined;
    }) as unknown as typeof this.ctx.ui.custom;
    return {
      component: () => state.component,
      text: (width = 80) => { assert.ok(state.component, "custom component was not mounted"); return state.component!.render(width).join("\n"); },
      input: (data: string) => { assert.ok(state.component, "custom component was not mounted"); state.component!.handleInput(data); },
      closed: () => state.closed,
    };
  }

  state() {
    return (this.runtime as unknown as { states: Map<string, unknown> }).states.get(this.opts.sessionId ?? "test-session") as
      | { turns: TurnRecord[]; redo: RedoItem[]; enabled: boolean; ready: boolean; reason?: string; settings: typeof DEFAULT_SETTINGS; storage?: { stateDir: string; configPath: string }; store?: Store; scope?: Scope; git?: GitRunner | null; capture?: Capture | null }
      | undefined;
  }

  async readStateFile(rel: string): Promise<string | null> {
    const st = this.state();
    if (!st?.storage) return null;
    try {
      return await fs.readFile(path.join(st.storage.stateDir, rel), "utf8");
    } catch {
      return null;
    }
  }
}

export async function createHarness(opts: HarnessOptions): Promise<Harness> {
  const h = new Harness(opts);
  await h.start();
  return h;
}
