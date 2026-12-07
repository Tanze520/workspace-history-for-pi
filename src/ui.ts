import { t } from "./i18n.ts";
import { truncateWidth, wrapPlain } from "./util.ts";

export const STATUS_KEY = "workspace-history-for-pi";

export interface UILike {
  notify(message: string, type?: string): void;
  setStatus(key: string, text: string | undefined): void;
  select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>;
  confirm(title: string, message: string): Promise<boolean>;
  setEditorText?(text: string): void;
  custom<T>(factory: (tui: unknown, theme: unknown, keybindings: unknown, done: (value: T) => void) => unknown, opts?: unknown): Promise<T | undefined>;
}

export interface CtxLike {
  cwd: string;
  mode: string;
  hasUI?: boolean;
  ui: UILike;
}

export function hasUI(ctx: CtxLike): boolean {
  if (typeof ctx.hasUI === "boolean") return ctx.hasUI;
  return ctx.mode === "tui";
}

/** 有 UI 时弹出选择；无 UI 或取消返回 undefined */
export async function selectChoice(ctx: CtxLike, title: string, options: string[]): Promise<string | undefined> {
  if (!hasUI(ctx)) return undefined;
  try {
    return await ctx.ui.select(title, options);
  } catch {
    return undefined;
  }
}

export async function confirmAction(ctx: CtxLike, title: string, message: string): Promise<boolean> {
  if (!hasUI(ctx)) return true;
  try {
    return await ctx.ui.confirm(title, message);
  } catch {
    return false;
  }
}

export function notify(ctx: CtxLike, message: string, type: "info" | "warning" | "error" = "info"): void {
  try {
    ctx.ui.notify(message, type);
  } catch {
    // 非 TUI 宿主可能不实现 notify
  }
}

export function setStatus(ctx: CtxLike, text: string | undefined): void {
  if (!hasUI(ctx)) return;
  try {
    ctx.ui.setStatus(STATUS_KEY, text);
  } catch {
    // ignore
  }
}

/** 选项 id（与语言无关）；显示文案用 undoLabels() 取当前语言 */
export const UNDO_OPTIONS = {
  filesConv: "filesConv",
  conv: "conv",
  files: "files",
  filesConvGit: "filesConvGit",
  cancel: "cancel",
  back: "back",
} as const;

export type UndoOptionId = (typeof UNDO_OPTIONS)[keyof typeof UNDO_OPTIONS];

export function undoLabels(): Record<UndoOptionId, string> {
  return {
    filesConv: t("undo.filesConv"),
    conv: t("undo.conv"),
    files: t("undo.files"),
    filesConvGit: t("undo.filesConvGit"),
    cancel: t("undo.cancel"),
    back: t("undo.back"),
  };
}

const KEYS = {
  up: "\x1b[A",
  down: "\x1b[B",
  pageUp: "\x1b[5~",
  pageDown: "\x1b[6~",
  home: "\x1b[H",
  end: "\x1b[F",
  enter: "\r",
  escape: "\x1b",
};

/** 滚动查看器：先按可视宽度折行（CJK 占 2 列），再按前缀着色 */
export async function showPatch(ctx: CtxLike, title: string, subtitle: string, lines: string[]): Promise<void> {
  if (ctx.mode !== "tui") return;
  try {
    await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
      const th = theme as {
        fg(color: string, s: string): string;
        bold(s: string): string;
      };
      const kb = keybindings as { matches(data: string, action: string): boolean };
      const term = tui as { terminal: { rows: number }; requestRender(): void };
      const styleLine = (line: string): string => {
        if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git") || line.startsWith("index ")) return th.fg("muted", line);
        if (line.startsWith("+")) return th.fg("success", line);
        if (line.startsWith("-")) return th.fg("error", line);
        if (line.startsWith("@@")) return th.fg("accent", line);
        return line;
      };
      let rows: string[] = lines;
      let rowsWidth = -1;
      let offset = 0;
      const pageSize = () => Math.max(5, term.terminal.rows - 6);
      const scrollTo = (next: number) => {
        offset = Math.max(0, Math.min(next, Math.max(0, rows.length - pageSize())));
        term.requestRender();
      };
      const build = (width: number) => {
        if (rowsWidth !== width) {
          rows = lines.flatMap((line) => wrapPlain(line, Math.max(1, width - 1)));
          rowsWidth = width;
          offset = Math.max(0, Math.min(offset, Math.max(0, rows.length - pageSize())));
        }
      };
      return {
        render(width: number): string[] {
          build(width);
          const page = pageSize();
          const shown = Math.min(rows.length, offset + page);
          // 先按可视宽度截断纯文本，再着色（ANSI 序列不占宽度）
          const half = Math.max(8, Math.floor((width - 4) / 2));
          return [
            th.fg("accent", "─".repeat(width)),
            truncateWidth(` ${th.bold(truncateWidth(title, half))}  ${th.fg("muted", truncateWidth(subtitle, half))}`, width + 64),
            ...rows.slice(offset, offset + page).map((line) => styleLine(truncateWidth(` ${line}`, width))),
            th.fg("dim", truncateWidth(` ${t("viewer.help", { shown, total: rows.length })}`, width)),
            th.fg("accent", "─".repeat(width)),
          ];
        },
        handleInput(data: string): void {
          if (kb.matches(data, "tui.select.cancel") || data === KEYS.escape || data === "q" || kb.matches(data, "tui.select.confirm") || data === KEYS.enter) done();
          else if (data === KEYS.up || data === "k") scrollTo(offset - 1);
          else if (data === KEYS.down || data === "j") scrollTo(offset + 1);
          else if (data === KEYS.pageUp || data === "b") scrollTo(offset - pageSize());
          else if (data === KEYS.pageDown || data === " ") scrollTo(offset + pageSize());
          else if (data === KEYS.home || data === "g") scrollTo(0);
          else if (data === KEYS.end || data === "G") scrollTo(rows.length);
        },
        invalidate(): void {},
      };
    });
  } catch {
    // 宿主不支持 custom UI
  }
}
