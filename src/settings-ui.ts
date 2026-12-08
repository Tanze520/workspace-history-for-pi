/** /workspace-history settings: a terminal page built from pi-tui's SelectList (the widget behind pi's /tools
 * and open-tui's settings page), selection dialogs over RPC, and a text summary where there is no UI.
 * pi-tui is loaded lazily so the extension still loads where the component library is unavailable. */
import type { Box, Key, SelectList, SelectItem, Text, TuiMouseEvent, TuiMouseEventResult, matchesKey } from "@earendil-works/pi-tui";
import { t, type Lang } from "./i18n.ts";
import type { OperationMode } from "./types.ts";
import { confirmAction, hasUI, notify, selectChoice, type CtxLike } from "./ui.ts";
import { previewText } from "./viewer-text.ts";

type Mode = OperationMode;
type ThemeLike = { fg?(color: string, text: string): string; bold?(text: string): string };
type TuiLike = { terminal?: { rows?: number }; requestRender?(): void };
interface Kit {
  Box: typeof Box; Text: typeof Text; SelectList: typeof SelectList; Key: typeof Key; matchesKey: typeof matchesKey;
  truncateToWidth: (text: string, maxWidth: number, ellipsis?: string) => string;
  visibleWidth: (text: string) => number;
}

export interface SettingsFileRow { key: string; value: string; gloss: string }
export interface SettingsView {
  /** Where the runtime flags live, for users who cannot open the page and must edit the file by hand. */
  configPath: string;
  enabled: boolean; enabledFromFlag: boolean;
  language: Lang; languageFromFlag: boolean;
  mode: Mode; modeFromFlag: boolean;
  /** Only .pi/settings.json can change these; the page shows them read-only. */
  file: SettingsFileRow[];
}
export interface SettingsModel {
  view(): Promise<SettingsView>;
  /** Each throws an Error whose message is meant for the user when refused or when the flag cannot be saved. */
  setEnabled(value: boolean): Promise<void>;
  setLanguage(value: Lang): Promise<void>;
  /** undefined clears the flag written here and falls back to `mode` in settings.json. */
  setMode(value: Mode | undefined): Promise<void>;
}

type SwitchId = "enabled" | "mode" | "language";
interface SwitchRow { id: SwitchId; label: string; value: string; detail: string; source: string }

const MODES: Mode[] = ["readonly", "review", "direct"];
const source = (flag: boolean) => (flag ? t("settings.source.flag") : t("settings.source.settings"));
const paint = (theme: ThemeLike, color: string, text: string): string => { try { return theme.fg?.(color, text) ?? text; } catch { return text; } };
const strong = (theme: ThemeLike, text: string): string => { try { return theme.bold?.(text) ?? text; } catch { return text; } };
const safe = (text: string, max = 512): string => previewText(text, max);
const listTheme = (theme: ThemeLike) => ({
  selectedPrefix: (s: string) => paint(theme, "accent", s),
  selectedText: (s: string) => paint(theme, "accent", s),
  description: (s: string) => paint(theme, "muted", s),
  scrollInfo: (s: string) => paint(theme, "dim", s),
  noMatch: (s: string) => paint(theme, "warning", s),
});

export function modeLabel(mode: Mode): string { return t("settings.modeValue", { mode, name: t(`mode.name.${mode}`) }); }
/** Row order of the language switch: Enter cycles 简体中文 → 繁體中文 → English. */
const LANGUAGES: Lang[] = ["zh", "zh-Hant", "en"];

export function languageLabel(language: Lang): string { return t(`settings.value.${language}`); }

function switchRows(view: SettingsView): SwitchRow[] {
  return [
    { id: "enabled", label: t("settings.enabled"), value: view.enabled ? t("settings.value.on") : t("settings.value.off"), detail: t("settings.enabled.desc", { source: source(view.enabledFromFlag) }), source: source(view.enabledFromFlag) },
    { id: "mode", label: t("settings.mode"), value: modeLabel(view.mode), detail: t("settings.mode.desc", { source: source(view.modeFromFlag) }), source: source(view.modeFromFlag) },
    { id: "language", label: t("settings.language"), value: languageLabel(view.language), detail: t("settings.language.desc", { source: source(view.languageFromFlag) }), source: source(view.languageFromFlag) },
  ];
}

/** Choosing direct takes a second Enter on its own row, so no host dialog has to stack on the overlay.
 * `default` clears the flag written by this page and falls back to settings.json. */
class ModeMenu {
  private readonly kit: Kit;
  private readonly theme: ThemeLike;
  private list: SelectList;
  private confirming = false;
  onSelect?: (mode: Mode | undefined) => void;
  onCancel?: () => void;
  constructor(kit: Kit, theme: ThemeLike, current: Mode, fromFlag: boolean) {
    this.kit = kit; this.theme = theme;
    this.list = this.build(fromFlag ? current : "default");
  }
  private items(): SelectItem[] {
    return [...MODES.map((mode) => ({
      value: mode,
      label: mode === "direct" && this.confirming ? t("settings.modeConfirm") : modeLabel(mode),
      description: mode === "direct" && this.confirming ? t("settings.modeConfirm.desc") : t(`settings.modeDesc.${mode}`),
    })), { value: "default", label: t("settings.modeDefault"), description: t("settings.modeDefault.desc") }];
  }
  private selected(): string { return this.list.getSelectedItem()?.value ?? "readonly"; }
  private build(selected: string): SelectList {
    const items = this.items();
    // Labels carry a Chinese gloss and the confirmation notice; give the primary column room for them.
    const list = new this.kit.SelectList(items, items.length, listTheme(this.theme), { minPrimaryColumnWidth: 22, maxPrimaryColumnWidth: 44 });
    list.setSelectedIndex(Math.max(0, items.findIndex((item) => item.value === selected)));
    list.onSelect = (item) => {
      if (item.value === "direct" && !this.confirming) { this.confirming = true; this.list = this.build("direct"); return; }
      this.onSelect?.(item.value === "default" ? undefined : item.value as Mode);
    };
    list.onCancel = () => this.onCancel?.();
    // Moving off the direct row withdraws the pending confirmation.
    list.onSelectionChange = () => { if (this.confirming) { this.confirming = false; this.list = this.build(this.selected()); } };
    return list;
  }
  handleInput(data: string): void { this.list.handleInput(data); }
  render(width: number): string[] {
    return [strong(this.theme, safe(t("settings.modeMenu.title"))), ...this.list.render(width), paint(this.theme, "dim", safe(t("settings.modeMenu.hint")))];
  }
  invalidate(): void { this.list.invalidate(); }
}

class SettingsPage {
  private readonly tui: TuiLike;
  private readonly theme: ThemeLike;
  private readonly kit: Kit;
  private readonly model: SettingsModel;
  private readonly done: () => void;
  private view: SettingsView;
  private tab: 0 | 1 = 0;
  private selectedId: SwitchId = "enabled";
  private list?: SelectList;
  private detail?: Text;
  private menu?: ModeMenu;
  private error?: string;
  private busy = false;
  private root: Box;
  private cached: string[] | undefined;
  private width = -1;
  private rows = -1;
  constructor(tui: TuiLike, theme: ThemeLike, kit: Kit, model: SettingsModel, view: SettingsView, done: () => void) {
    this.tui = tui; this.theme = theme; this.kit = kit; this.model = model; this.view = view; this.done = done;
    this.root = this.rebuild();
  }

  render(width: number): string[] {
    if (width !== this.width || this.tui.terminal?.rows !== this.rows) {
      this.width = width; this.rows = this.tui.terminal?.rows ?? -1;
      this.root = this.rebuild();
    }
    return (this.cached ??= [...this.root.render(width)]);
  }
  invalidate(): void { this.cached = undefined; this.root.invalidate(); }

  handleInput(data: string): void {
    const { kit } = this;
    this.invalidate(); // the menu may swap its inner list; never serve the previous frame
    if (kit.matchesKey(data, kit.Key.tab) || kit.matchesKey(data, kit.Key.right)) { this.switchTab(1); return; }
    if (kit.matchesKey(data, kit.Key.shift("tab")) || kit.matchesKey(data, kit.Key.left)) { this.switchTab(-1); return; }
    if (kit.matchesKey(data, kit.Key.escape)) {
      if (this.menu) { this.menu = undefined; this.root = this.rebuild(); } else this.done();
      return;
    }
    if (!this.menu && data === "q") { this.done(); return; }
    if (this.menu) { this.menu.handleInput(data === " " ? "\r" : data); return; }
    if (this.tab === 1) return;
    if (data === " ") { void this.activate(this.selectedId); return; }
    this.list?.handleInput(data);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const result = this.root.handleMouse(event) as { handled: boolean; render?: boolean } | undefined;
    return result ? { handled: result.handled, render: result.render } : undefined;
  }

  component() {
    return {
      // PageUp/PageDown belong to the list, not to the transcript underneath the overlay.
      capturesViewportInput: true,
      render: (width: number) => this.render(width),
      invalidate: () => this.invalidate(),
      handleInput: (data: string) => { this.handleInput(data); this.tui.requestRender?.(); },
      handleMouse: (event: TuiMouseEvent) => {
        const result = this.handleMouse(event);
        if (result?.handled && result.render !== false) this.tui.requestRender?.();
        return result;
      },
    };
  }

  private switchTab(delta: number): void {
    this.menu = undefined;
    this.tab = ((this.tab + delta + 2) % 2) as 0 | 1;
    this.root = this.rebuild();
  }

  private async activate(id: SwitchId): Promise<void> {
    if (this.busy) return;
    if (id === "mode") {
      const menu = new ModeMenu(this.kit, this.theme, this.view.mode, this.view.modeFromFlag);
      menu.onSelect = (mode) => { this.menu = undefined; void this.apply(() => this.model.setMode(mode)); };
      menu.onCancel = () => { this.menu = undefined; this.root = this.rebuild(); };
      this.menu = menu;
      this.root = this.rebuild();
      return;
    }
    await this.apply(() => (id === "enabled" ? this.model.setEnabled(!this.view.enabled) : this.model.setLanguage(LANGUAGES[(LANGUAGES.indexOf(this.view.language) + 1) % LANGUAGES.length])));
  }

  private async apply(change: () => Promise<void>): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    // Leave the menu at once and show the previous value; a width-triggered re-render must not race the save.
    this.root = this.rebuild();
    try { await change(); this.view = await this.model.view(); this.error = undefined; }
    catch (error) { this.error = (error as Error).message; }
    finally { this.busy = false; }
    this.root = this.rebuild();
    this.tui.requestRender?.();
  }

  private rebuild(): Box {
    const { kit, theme } = this;
    const root = new kit.Box(1, 0);
    this.list = undefined; this.detail = undefined;
    const text = (value: string) => new kit.Text(value, 0, 0); // pi-tui Text defaults to 1 row/col of padding; the Box already pads
    root.addChild(text(strong(theme, paint(theme, "accent", safe(t("settings.title"))))));
    root.addChild(text(""));
    const tabs = [t("settings.tab.switches"), t("settings.tab.file")].map((label, index) => (index === this.tab ? paint(theme, "accent", `[${label}]`) : paint(theme, "dim", ` ${label} `))).join(" ");
    root.addChild(text(tabs));
    root.addChild(text(paint(theme, "dim", safe(t("settings.hint")))));
    if (this.error) root.addChild(text(paint(theme, "error", safe(this.error))));
    root.addChild(text(""));
    if (this.menu) {
      root.addChild(this.menu);
    } else if (this.tab === 0) {
      const rows = switchRows(this.view);
      const items = rows.map((row) => ({ value: row.id, label: row.label, description: row.value }));
      const list = new kit.SelectList(items, items.length, listTheme(theme));
      list.setSelectedIndex(Math.max(0, rows.findIndex((row) => row.id === this.selectedId)));
      list.onSelect = (item) => void this.activate(item.value as SwitchId);
      list.onCancel = () => this.done();
      const detail = text(paint(theme, "muted", safe(rows.find((row) => row.id === this.selectedId)?.detail ?? "")));
      list.onSelectionChange = (item) => {
        this.selectedId = item.value as SwitchId;
        detail.setText(paint(theme, "muted", safe(rows.find((row) => row.id === this.selectedId)?.detail ?? "")));
        detail.invalidate();
        this.cached = undefined;
      };
      this.list = list; this.detail = detail;
      root.addChild(list);
      root.addChild(text(""));
      root.addChild(detail);
    } else {
      const rows = this.view.file;
      root.addChild(text(paint(theme, "muted", safe(t("settings.file.title")))));
      root.addChild(text(""));
      const labelWidth = Math.min(28, Math.max(0, ...rows.map((row) => kit.visibleWidth(row.key))));
      const room = Math.max(1, (this.tui.terminal?.rows ?? 30) - 8);
      // Truncate to the Box's inner width so Text does not wrap the line again; drop the gloss on narrow terminals.
      const inner = this.width > 0 ? Math.max(1, this.width - 2) : 160;
      const compact = this.width >= 0 && this.width < 60;
      for (const row of rows.slice(0, room)) {
        const key = safe(row.key), value = safe(row.value);
        const padded = key + " ".repeat(Math.max(0, labelWidth - kit.visibleWidth(key)));
        const line = compact ? `${padded}  ${value}` : `${padded}  ${value}   ${paint(theme, "dim", safe(row.gloss))}`;
        root.addChild(text(kit.truncateToWidth(line, inner, "")));
      }
      if (rows.length > room) root.addChild(text(paint(theme, "dim", t("settings.file.more", { n: rows.length - room }))));
      root.addChild(text(""));
      root.addChild(text(paint(theme, "dim", safe(t("settings.file.hint")))));
    }
    this.cached = undefined;
    return root;
  }
}

async function loadKit(): Promise<Kit | undefined> {
  try { return (await import("@earendil-works/pi-tui")) as unknown as Kit; } catch { return undefined; }
}

function summary(view: SettingsView): string {
  return [
    t("settings.summary.header"),
    ...switchRows(view).map((row) => `${row.label}：${row.value}（${row.source}）`),
    "",
    t("settings.summary.file", { lines: view.file.map((row) => `${row.key}=${row.value}`).join(", ") }),
    "",
    t("settings.summary.howto", { config: view.configPath }),
  ].join("\n");
}

/** RPC and other clients with dialogs but no custom components: pick a setting, then a value. */
async function dialogFlow(ctx: CtxLike, model: SettingsModel, view: SettingsView): Promise<void> {
  const rows = switchRows(view);
  const picked = await selectChoice(ctx, t("settings.title"), rows.map((row) => row.label));
  const row = rows.find((candidate) => candidate.label === picked);
  if (!row) return;
  try {
    let value: string | undefined;
    if (row.id === "enabled") {
      const on = t("settings.value.on");
      value = await selectChoice(ctx, t("settings.pickValue", { name: row.label }), [on, t("settings.value.off")]);
      if (value) await model.setEnabled(value === on);
    } else if (row.id === "mode") {
      const labels = [...MODES.map(modeLabel), t("settings.modeDefault")];
      value = await selectChoice(ctx, t("settings.pickValue", { name: row.label }), labels);
      const mode = MODES[labels.indexOf(value ?? "")];
      if (mode === "direct" && view.mode !== "direct" && !(await confirmAction(ctx, t("mode.directTitle"), t("mode.directConfirm")))) {
        notify(ctx, t("mode.kept", { mode: view.mode, name: t(`mode.name.${view.mode}`) }));
        return;
      }
      if (value) await model.setMode(mode);
    } else {
      const labels = LANGUAGES.map(languageLabel);
      value = await selectChoice(ctx, t("settings.pickValue", { name: row.label }), labels);
      if (value) await model.setLanguage(LANGUAGES[labels.indexOf(value)]);
    }
    if (value) notify(ctx, t("settings.applied", { name: row.label, value }));
  } catch (error) {
    notify(ctx, (error as Error).message, "warning");
  }
}

async function pageFlow(ctx: CtxLike, model: SettingsModel, view: SettingsView, kit: Kit): Promise<void> {
  let mounted = false;
  try {
    await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
      mounted = true;
      return new SettingsPage(tui, theme, kit, model, view, () => done(undefined)).component();
    }, { overlay: true });
  } catch (error) {
    if (mounted) throw error; // A host failure after mount must not look like a successful close.
    notify(ctx, t("settings.openFailed", { msg: safe(error instanceof Error ? error.message : String(error), 256) }), "warning");
  }
}

export async function openSettings(ctx: CtxLike & { mode: string }, model: SettingsModel): Promise<void> {
  let view: SettingsView;
  try { view = await model.view(); }
  catch (error) { notify(ctx, (error as Error).message, "warning"); return; }
  if (ctx.mode === "tui") {
    const kit = await loadKit();
    if (kit) return pageFlow(ctx, model, view, kit);
  }
  if (hasUI(ctx)) return dialogFlow(ctx, model, view);
  notify(ctx, summary(view));
}
