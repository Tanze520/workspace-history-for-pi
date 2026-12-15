import { t } from "./i18n.ts";
import { previewText, terminalText } from "./viewer-text.ts";

export const STATUS_KEY = "workspace-history-for-pi";

export interface ViewerWidths {
  visibleWidth(text: string): number;
  truncateToWidth(text: string, width: number, ellipsis?: string): string;
  wrapTextWithAnsi(text: string, width: number): string[];
}

type Color = "accent" | "muted" | "dim" | "success" | "error";
interface ViewerTheme {
  fg?(color: Color, text: string): string;
  bold?(text: string): string;
}
interface ViewerTui {
  terminal?: { rows: number };
  requestRender?(): void;
}
interface ViewerKeys {
  matches?(data: string, action: "tui.select.cancel" | "tui.select.confirm"): boolean;
}
export interface ViewerComponent {
  render(width: number): string[];
  handleInput(data: string): void;
  invalidate(): void;
}

export interface UILike {
  notify(message: string, type?: "info" | "warning" | "error"): void;
  setStatus(key: string, text: string | undefined): void;
  select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>;
  confirm(title: string, message: string): Promise<boolean>;
  input?(title: string, placeholder?: string): Promise<string | undefined>;
  setEditorText?(text: string): void;
  /** Options such as `{ overlay: true }` are passed through to the host; older hosts ignore them. */
  custom<T>(factory: (tui: ViewerTui, theme: ViewerTheme, keybindings: ViewerKeys, done: (value: T) => void) => ViewerComponent, options?: { overlay?: boolean }): Promise<T | undefined>;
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

/** Return the original option, never a sanitized look-alike or an unknown host response. */
export async function selectChoice(ctx: CtxLike, title: string, options: string[]): Promise<string | undefined> {
  if (!hasUI(ctx)) return undefined;
  try {
    const labels = options.map((option) => terminalText(option));
    const picked = await ctx.ui.select(terminalText(title), labels);
    if (picked === undefined) return undefined;
    const index = labels.indexOf(picked);
    return index !== -1 && index === labels.lastIndexOf(picked) ? options[index] : undefined;
  } catch {
    return undefined;
  }
}

export async function confirmAction(ctx: CtxLike, title: string, message: string): Promise<boolean> {
  if (!hasUI(ctx)) return false;
  try {
    return (await ctx.ui.confirm(terminalText(title), terminalText(message, true))) === true;
  } catch {
    return false;
  }
}

export function notify(ctx: CtxLike, message: string, type: "info" | "warning" | "error" = "info"): void {
  try {
    ctx.ui.notify(terminalText(message, true), type);
  } catch {
    // A host without a working notification UI must not interrupt the command.
  }
}

export function setStatus(ctx: CtxLike, text: string | undefined): void {
  if (!hasUI(ctx)) return;
  try {
    ctx.ui.setStatus(STATUS_KEY, text === undefined ? undefined : terminalText(text));
  } catch {
    // Status rendering is optional, even when the host supports dialogs.
  }
}

/** Keep choice IDs independent of the labels returned by undoLabels() for the active language. */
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

const plainAscii = (text: string): string => text.replace(/[^\x20-\x7e]/gu, "?");
// Used only when the host primitives aren't available. Inputs to these three methods are printable ASCII.
const asciiWidths: ViewerWidths = {
  visibleWidth: (s) => s.length,
  truncateToWidth: (s, w) => s.slice(0, w),
  wrapTextWithAnsi(s, w) {
    const rows: string[] = [];
    for (let i = 0; i < s.length; i += w) rows.push(s.slice(i, i + w));
    return rows.length ? rows : [""];
  },
};

async function hostWidths(): Promise<ViewerWidths> {
  // pi's extension loader resolves this alias; importing ui.ts alone needs no peer dependencies.
  try {
    const host = await import("@earendil-works/pi-tui");
    if (typeof host.visibleWidth === "function" && typeof host.truncateToWidth === "function" && typeof host.wrapTextWithAnsi === "function") return host;
  } catch {
    // Standalone Node, or an older host: don't estimate the widths of Unicode or styled strings.
  }
  return asciiWidths;
}

function lineColor(line: string): Color | undefined {
  if (/^(\+\+\+ |--- |diff --git |index )/.test(line)) return "muted";
  if (line.startsWith("+")) return "success";
  if (line.startsWith("-")) return "error";
  if (line.startsWith("@@")) return "accent";
  return undefined;
}

const SGR = /\x1b\[[\d;:]*m/g;
const MAX_WRAPPED_ROWS = 8192;

function patchViewer(tui: ViewerTui, theme: ViewerTheme, keys: ViewerKeys, done: () => void,
  widths: ViewerWidths, title: string, subtitle: string, lines: string[]): ViewerComponent {
  const plain = (s: string, limit: number): string => {
    const safe = previewText(s, limit);
    return widths === asciiWidths ? plainAscii(safe) : safe;
  };
  // Only SGR from the active theme may decorate the exact sanitized text. A broken theme
  // degrades locally, not in a catch around custom() (actual rendering happens later).
  const paint = (s: string, style?: Color | "bold"): string => {
    if (!style || widths === asciiWidths) return s;
    try {
      const styled = style === "bold" ? theme?.bold?.(s) : theme?.fg?.(style, s);
      if (typeof styled === "string" && styled.replace(SGR, "") === s.replace(SGR, "")) return styled;
    } catch { /* unsupported theme hook/token */ }
    return s;
  };
  const fit = (s: string, width: number): string => {
    const clipped = widths.truncateToWidth(s, width, "");
    const columns = widths.visibleWidth(clipped);
    // Do not hand an over-wide row (even from an incompatible width provider) to pi's renderer.
    const unstyled = clipped.replace(SGR, "");
    return columns >= 0 && columns <= width && terminalText(unstyled) === unstyled ? clipped : plainAscii(s.replace(SGR, "")).slice(0, width);
  };

  let rows: { text: string; color?: Color }[] = [];
  let cachedWidth = -1;
  let offset = 0;
  const pageSize = (): number => {
    try {
      const height = tui?.terminal?.rows;
      if (typeof height === "number" && Number.isFinite(height)) return Math.max(1, Math.min(1024, Math.floor(height) - 6));
    } catch { /* unavailable terminal */ }
    return 16;
  };
  const clamp = (pos: number): number => Math.max(0, Math.min(pos, rows.length - pageSize()));
  const layout = (width: number): void => {
    if (cachedWidth === width) return;
    rows = [];
    outer: for (const source of lines) {
      const safe = plain(source, 4096);
      const color = lineColor(safe);
      for (const text of widths.wrapTextWithAnsi(safe, width)) {
        if (rows.length === MAX_WRAPPED_ROWS) {
          rows[rows.length - 1] = { text: plain(t("diff.truncated", { n: lines.length }), 256), color: "dim" };
          break outer;
        }
        rows.push({ text, color });
      }
    }
    cachedWidth = width;
  };
  const matches = (data: string, action: "tui.select.cancel" | "tui.select.confirm"): boolean => {
    try { return keys?.matches?.(data, action) === true; } catch { return false; }
  };
  return {
    render(available: number): string[] {
      const width = Number.isFinite(available) ? Math.max(0, Math.min(4096, Math.floor(available))) : 0;
      if (!width) return [""];
      try {
        const indent = width > 2 ? " " : "";
        layout(width - indent.length);
        offset = clamp(offset); // height can change without a width change
        const page = rows.slice(offset, offset + pageSize());
        const titleWidth = Math.max(1, Math.floor((width - indent.length - 2) / 2));
        const border = paint((widths === asciiWidths ? "-" : "─").repeat(width), "accent");
        return [
          border,
          indent + paint(fit(plain(title, 1024), titleWidth), "bold") + "  " + paint(plain(subtitle, 1024), "muted"),
          ...page.map((row) => indent + paint(row.text, row.color)),
          paint(indent + plain(t("viewer.help", { shown: offset + page.length, total: rows.length }), 256), "dim"),
          border,
        ].map((row) => fit(row, width)); // AFTER margins, styling, and header composition; no exceptions.
      } catch {
        cachedWidth = -1;
        return ["Diff preview unavailable".slice(0, width)]; // printable ASCII, even if the width provider threw
      }
    },
    handleInput(data: string): void {
      if (data === "q" || data === "\x1b" || data === "\r" || matches(data, "tui.select.cancel") || matches(data, "tui.select.confirm")) {
        done();
        return;
      }
      switch (data) {
        case "k": case "\x1b[A": offset = clamp(offset - 1); break;
        case "j": case "\x1b[B": offset = clamp(offset + 1); break;
        case "b": case "\x1b[5~": offset = clamp(offset - pageSize()); break;
        case " ": case "\x1b[6~": offset = clamp(offset + pageSize()); break;
        case "g": case "\x1b[H": offset = 0; break;
        case "G": case "\x1b[F": offset = clamp(rows.length); break;
        default: return;
      }
      try { tui?.requestRender?.(); } catch { /* host already disposed */ }
    },
    invalidate(): void { cachedWidth = -1; },
  };
}

export async function showPatch(ctx: CtxLike, title: string, subtitle: string, lines: string[], widths?: ViewerWidths): Promise<void> {
  if (!hasUI(ctx) || ctx.mode !== "tui") return;
  const provider = widths ?? await hostWidths();
  let mounted = false;
  try {
    await ctx.ui.custom<void>((tui, theme, keys, done) => {
      mounted = true;
      return patchViewer(tui, theme, keys, done, provider, title, subtitle, lines);
    });
  } catch (error) {
    if (mounted) throw error; // Don't turn a host/render failure after mount into a successful open.
    notify(ctx, t("diff.failed", { msg: previewText(error instanceof Error ? error.message : String(error), 256) }), "warning");
  }
}
