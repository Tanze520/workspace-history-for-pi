import { promises as fs } from "node:fs";
import path from "node:path";
import { Runtime, type PiCtx, type PiLike, type SessionEntry } from "../../src/controller.ts";
import { DEFAULT_SETTINGS } from "../../src/config.ts";
import { setLang } from "../../src/i18n.ts";
import type { RedoItem, Scope, TurnRecord } from "../../src/types.ts";
import type { Store } from "../../src/store.ts";

export interface HarnessOptions {
  cwd: string;
  /** TUI 宿主；false 模拟 print 模式 */
  hasUI?: boolean;
  /** ctx.ui.select 依次返回的选项；用完返回 undefined（取消） */
  choices?: string[];
  /** ctx.ui.confirm 依次返回的值；默认 true */
  confirms?: boolean[];
  sessionId?: string;
}

export interface LogEntry {
  message: string;
  type: string;
}

export class Harness {
  readonly entries: SessionEntry[] = [];
  leafId = "";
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
    setLang("zh"); // 测试默认中文；i18n 用例自行切换
    this.opts = opts;
    this.choices = [...(opts.choices ?? [])];
    this.confirms = [...(opts.confirms ?? [])];
    const hasUI = opts.hasUI ?? false;
    const sessionDir = path.join(opts.cwd, ".test-sessions");
    const harness = this;
    this.pi = {
      on(event, handler) {
        harness.handlers.set(event, handler as (event: unknown, ctx: PiCtx) => unknown);
      },
      registerCommand(name, def) {
        harness.commands.set(name, def);
      },
      appendEntry(customType, data) {
        harness.anchors.push({ type: customType, data });
        harness.addEntry({ type: "custom", customType, data });
        return undefined;
      },
    };
    this.ctx = {
      cwd: opts.cwd,
      mode: hasUI ? "tui" : "print",
      hasUI,
      sessionManager: {
        getSessionId: () => opts.sessionId ?? "test-session",
        getSessionDir: () => sessionDir,
        getBranch: (leafId?: string) => harness.branch(leafId ?? harness.leafId),
        getLeafId: () => harness.leafId,
        getEntries: () => [...harness.entries],
      },
      waitForIdle: async () => {},
      navigateTree: async (targetId: string) => {
        const prep = { preparation: { targetId, oldLeafId: harness.leafId }, signal: undefined };
        const r = (await harness.fire("session_before_tree", prep)) as { cancel?: boolean } | undefined;
        if (r?.cancel) throw new Error("navigation cancelled");
        harness.leafId = targetId;
        await harness.fire("session_tree", { newLeafId: targetId, oldLeafId: prep.preparation.oldLeafId });
      },
      isProjectTrusted: () => true,
      ui: {
        notify: (message, type = "info") => {
          harness.log.push({ message, type });
        },
        setStatus: (_key, text) => {
          harness.status = text;
        },
        select: async (_title: string, options: string[]) => {
          const c = harness.choices.shift();
          return c !== undefined && options.includes(c) ? c : c !== undefined ? c : undefined;
        },
        confirm: async () => (harness.confirms.length ? harness.confirms.shift()! : true),
        setEditorText: (text) => {
          harness.editorText = text;
        },
        custom: async () => undefined,
      },
    };
    this.runtime = new Runtime(this.pi, ".pi");
    this.runtime.register();
    // 与 pi 一致：会话第一个 entry 是根节点（type session），用户消息总有父节点
    this.addEntry({ type: "session" });
  }

  async start(): Promise<void> {
    await this.fire("session_start", { cwd: this.opts.cwd });
  }

  async fire(event: string, ev: unknown): Promise<unknown> {
    const h = this.handlers.get(event);
    if (!h) throw new Error(`no handler for ${event}`);
    const result = await h(ev, this.ctx);
    this.hookReturns.push({ event, result });
    return result;
  }

  addEntry(e: Omit<SessionEntry, "id" | "parentId"> & { id?: string; parentId?: string }): SessionEntry {
    const entry: SessionEntry = { id: e.id ?? `e${this.entries.length + 1}`, parentId: e.parentId ?? this.leafId, ...e };
    this.entries.push(entry);
    this.leafId = entry.id;
    return entry;
  }

  addUser(text: string): SessionEntry {
    return this.addEntry({ type: "message", message: { role: "user", content: [{ type: "text", text }] } });
  }

  addAssistant(text = "ok"): SessionEntry {
    return this.addEntry({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } });
  }

  branch(leafId: string): SessionEntry[] {
    const out: SessionEntry[] = [];
    let cur = this.entries.find((e) => e.id === leafId);
    while (cur) {
      out.unshift(cur);
      cur = cur.parentId ? this.entries.find((e) => e.id === cur!.parentId) : undefined;
    }
    return out;
  }

  /** 模拟一轮 agent：input → user entry → turn_start → tool_call → 改文件 → assistant → agent_settled */
  async runTurn(text: string, mutate?: () => Promise<void>): Promise<void> {
    await this.fire("input", { type: "input", text, source: "interactive" });
    this.addUser(text);
    await this.fire("turn_start", { type: "turn_start", turnIndex: 0, timestamp: 0 });
    await this.fire("tool_call", { type: "tool_call", toolName: "bash" });
    if (mutate) await mutate();
    this.addAssistant();
    await this.fire("agent_settled", { type: "agent_settled", aborted: false });
    // TUI 模式下 agent_settled 不阻塞，这里等后台记录完成，模拟命令里的 waitForIdle + settlePending
    await this.runtime.whenSettled(this.ctx);
  }

  async command(name: string, args = ""): Promise<void> {
    const cmd = this.commands.get(name);
    if (!cmd) throw new Error(`no command /${name}`);
    await cmd.handler(args, this.ctx);
  }

  state() {
    return (this.runtime as unknown as { states: Map<string, unknown> }).states.get(this.opts.sessionId ?? "test-session") as
      | { turns: TurnRecord[]; redo: RedoItem[]; enabled: boolean; ready: boolean; reason?: string; settings: typeof DEFAULT_SETTINGS; storage?: { stateDir: string }; store?: Store; scope?: Scope }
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
