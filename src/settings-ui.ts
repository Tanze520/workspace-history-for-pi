/**
 * Load pi-tui only when mounting the interactive settings page.
 * Use dialogs for RPC clients and a text summary when no UI is available.
 */
import type { Box, Input, Key, SelectList, SelectItem, Text, TuiMouseEvent, TuiMouseEventResult, matchesKey } from "@earendil-works/pi-tui";
import { t, type Lang } from "./i18n.ts";
import type { OperationMode } from "./types.ts";
import { confirmAction, hasUI, notify, selectChoice, type CtxLike } from "./ui.ts";
import { previewText, terminalText } from "./viewer-text.ts";

type Mode = OperationMode;
type ThemeLike = { fg?(color: string, text: string): string; bold?(text: string): string };
type TuiLike = { terminal?: { rows?: number }; requestRender?(): void };
interface Kit {
  Box: typeof Box; Text: typeof Text; SelectList: typeof SelectList; Input: typeof Input; Key: typeof Key; matchesKey: typeof matchesKey;
  truncateToWidth: (text: string, maxWidth: number, ellipsis?: string) => string;
  wrapTextWithAnsi: (text: string, width: number) => string[];
  visibleWidth: (text: string) => number;
}

export interface SettingsFileRow {
  key: string; value: string; gloss: string;
  /** Editable value, distinct from the human-readable preview (e.g. bytes or a JSON array). */
  raw?: string;
  options?: string[];
  fromFlag?: boolean;
  risky?: boolean;
}
export interface SettingsView {
  /** Where the runtime flags live, for users who cannot open the page and must edit the file by hand. */
  configPath: string;
  enabled: boolean; enabledFromFlag: boolean;
  language: Lang; languageFromFlag: boolean;
  /** Effective mode for this session, including any in-memory override. */
  mode: Mode;
  sessionMode?: Mode;
  /** Shared default and its config.json flag, independent of the session override. */
  defaultMode?: Mode; modeFromFlag: boolean;
  /** Mode inherited from settings.json when the shared flag is cleared. */
  workspaceMode?: Mode;
  /** Preview of the values that will apply on the next /reload, in display order. */
  file: SettingsFileRow[];
}
export interface SettingsModel {
  view(): Promise<SettingsView>;
  /** Each throws an Error whose message is meant for the user when refused or when the flag cannot be saved. */
  setEnabled(value: boolean): Promise<void>;
  setLanguage(value: Lang): Promise<void>;
  /** undefined clears only the in-memory override, inheriting the shared default. */
  setSessionMode?(value: Mode | undefined, confirmedDirect: boolean, inherited?: Mode): Promise<void>;
  /** undefined clears the flag written here and falls back to `mode` in settings.json. */
  setMode(value: Mode | undefined, confirmedDirect: boolean, inherited?: Mode): Promise<void>;
  /** Save a local override, or clear it to inherit the workspace value. */
  setFile?(key: string, value: string | undefined): Promise<void>;
}

type ModeId = "sessionMode" | "mode";
type SwitchId = "enabled" | ModeId | "language";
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
/** The language switch cycles through Simplified Chinese, Traditional Chinese and English. */
const LANGUAGES: Lang[] = ["zh", "zh-Hant", "en"];

export function languageLabel(language: Lang): string { return t(`settings.value.${language}`); }

const defaultMode = (view: SettingsView): Mode => view.defaultMode ?? view.mode;
const effectiveMode = (view: SettingsView): string => t("settings.effectiveMode", { mode: modeLabel(view.mode) });

function switchRows(view: SettingsView, includeSession = true): SwitchRow[] {
  const rows: SwitchRow[] = [
    { id: "enabled", label: t("settings.enabled"), value: view.enabled ? t("settings.value.on") : t("settings.value.off"), detail: t("settings.enabled.desc", { source: source(view.enabledFromFlag) }), source: source(view.enabledFromFlag) },
  ];
  if (includeSession) {
    const origin = view.sessionMode === undefined ? t("settings.inherited") : t("settings.temporary");
    rows.push({
      id: "sessionMode", label: t("settings.sessionMode"), value: modeLabel(view.mode),
      detail: t("settings.sessionMode.desc", { source: origin }), source: origin,
    });
  }
  rows.push(
    { id: "mode", label: t("settings.mode"), value: modeLabel(defaultMode(view)), detail: t("settings.mode.desc", { source: source(view.modeFromFlag) }), source: source(view.modeFromFlag) },
    { id: "language", label: t("settings.language"), value: languageLabel(view.language), detail: t("settings.language.desc", { source: source(view.languageFromFlag) }), source: source(view.languageFromFlag) },
  );
  return rows;
}

/** Snapshot the inheritance shown in the menu so the controller can recheck it at save time. */
function modeTarget(id: ModeId, view: SettingsView, model: SettingsModel) {
  const session = id === "sessionMode";
  const inherited = session ? defaultMode(view) : view.workspaceMode ?? "readonly";
  const current = session ? view.mode : defaultMode(view);
  return {
    label: t(`settings.${id}`),
    current,
    selected: session ? view.sessionMode : view.modeFromFlag ? current : undefined,
    inherited,
    defaultLabel: session ? t("settings.sessionDefault") : t("settings.modeDefault"),
    defaultDetail: session ? t("settings.inherited") : t("settings.modeDefault.desc"),
    requiresConfirmation: (mode: Mode | undefined) => (mode ?? inherited) === "direct",
    save: (mode: Mode | undefined, confirmed: boolean) => session
      ? model.setSessionMode!(mode, confirmed, inherited)
      : model.setMode(mode, confirmed, inherited),
  };
}

/** Choosing direct takes a second Enter on its own row, including via either default. */
class ModeMenu {
  private readonly kit: Kit;
  private readonly theme: ThemeLike;
  private list: SelectList;
  private confirming?: string;
  private readonly target: ReturnType<typeof modeTarget>;
  onSelect?: (mode: Mode | undefined, confirmed: boolean) => void;
  onCancel?: () => void;
  constructor(kit: Kit, theme: ThemeLike, target: ReturnType<typeof modeTarget>) {
    this.target = target;
    this.kit = kit; this.theme = theme;
    this.list = this.build(target.selected ?? "default");
  }
  private items(): SelectItem[] {
    return [...MODES.map((mode) => ({
      value: mode,
      label: this.confirming === mode ? t("settings.modeConfirm") : modeLabel(mode),
      description: this.confirming === mode ? t("settings.modeConfirm.desc") : t(`settings.modeDesc.${mode}`),
    })), {
      value: "default",
      label: this.confirming === "default" ? t("settings.modeConfirm") : this.target.defaultLabel,
      description: `${modeLabel(this.target.inherited)} · ${this.target.defaultDetail}`,
    }];
  }
  private selected(): string { return this.list.getSelectedItem()?.value ?? "readonly"; }
  private build(selected: string): SelectList {
    const items = this.items();
    // Leave room for localized mode names and the confirmation prompt.
    const list = new this.kit.SelectList(items, items.length, listTheme(this.theme), { minPrimaryColumnWidth: 22, maxPrimaryColumnWidth: 44 });
    list.setSelectedIndex(Math.max(0, items.findIndex((item) => item.value === selected)));
    list.onSelect = (item) => {
      const mode = item.value === "default" ? undefined : item.value as Mode;
      if (this.target.requiresConfirmation(mode) && this.confirming !== item.value) {
        this.confirming = item.value;
        this.list = this.build(item.value);
        return;
      }
      this.onSelect?.(mode, this.confirming === item.value);
    };
    list.onCancel = () => this.onCancel?.();
    // Confirmation applies only to the row on which it was requested.
    list.onSelectionChange = () => { if (this.confirming) { this.confirming = undefined; this.list = this.build(this.selected()); } };
    return list;
  }
  handleInput(data: string): void { this.list.handleInput(data); }
  render(width: number): string[] {
    return [strong(this.theme, safe(`${t("settings.modeMenu.title")} · ${this.target.label}`)), ...this.list.render(width), paint(this.theme, "dim", safe(t("settings.modeMenu.hint")))];
  }
  invalidate(): void { this.list.invalidate(); }
}

const editValue = (row: SettingsFileRow) => row.raw ?? row.value;
const fileChoices = (row: SettingsFileRow) => [
  ...(row.options?.length ? row.options : [t("settings.file.edit")]),
  ...(row.fromFlag ? [t("settings.file.reset")] : []),
];
const proposed = (row: SettingsFileRow, value: string | undefined) => `${row.key} → ${value ?? t("settings.file.reset")}`;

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
  private menu?: ModeMenu;
  private fileKey?: string;
  private editor?: { row: SettingsFileRow; input?: Input; choice: number };
  private pending?: { row: SettingsFileRow; value: string | undefined };
  private saved = false;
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
    const rows = this.tui.terminal?.rows ?? -1;
    if (width !== this.width || rows !== this.rows) {
      this.width = width; this.rows = rows;
      // Do not rebuild a frame with new translations and stale settings while a save is pending.
      if (this.busy) this.invalidate(); else this.root = this.rebuild();
    }
    return (this.cached ??= [...this.root.render(width)]);
  }
  invalidate(): void { this.cached = undefined; this.root.invalidate(); }

  handleInput(data: string): void {
    const { kit } = this;
    if (this.busy) return;
    this.invalidate(); // the menu may swap its inner list; never serve the previous frame
    if (kit.matchesKey(data, kit.Key.tab) || kit.matchesKey(data, kit.Key.shift("tab"))) { this.switchTab(); return; }
    if (this.pending) {
      const { row, value } = this.pending;
      if (kit.matchesKey(data, kit.Key.enter)) { this.saveFile(row, value); return; }
      if (kit.matchesKey(data, kit.Key.escape) || kit.matchesKey(data, kit.Key.ctrl("c"))) this.cancelEdit();
      return;
    }
    // While typing, arrows, spaces and q belong to Input, not to the surrounding page.
    const input = this.editor?.input;
    if (input) {
      input.handleInput(data);
      const clean = terminalText(input.getValue()); // bracketed paste can contain terminal commands
      if (clean !== input.getValue()) input.setValue(clean);
      return;
    }
    if (kit.matchesKey(data, kit.Key.right) || kit.matchesKey(data, kit.Key.left)) { this.switchTab(); return; }
    if (kit.matchesKey(data, kit.Key.escape)) {
      if (this.menu || this.editor) this.cancelEdit(); else this.done();
      return;
    }
    if (!this.menu && !this.editor && data === "q") { this.done(); return; }
    if (this.menu) { this.menu.handleInput(data === " " ? "\r" : data); return; }
    if (this.tab === 1) {
      if (!this.editor && data === "r") {
        const row = this.view.file.find((item) => item.key === this.fileKey);
        if (row?.fromFlag) this.submitFile(row, undefined);
      } else this.list?.handleInput(data === " " ? "\r" : data);
      return;
    }
    if (data === " ") { void this.activate(this.selectedId); return; }
    this.list?.handleInput(data);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.busy) return;
    this.cached = undefined;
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

  private switchTab(): void {
    this.tab = this.tab === 0 ? 1 : 0;
    this.cancelEdit();
  }

  private cancelEdit(): void {
    this.menu = undefined;
    this.editor = undefined;
    this.pending = undefined;
    this.error = undefined;
    this.saved = false;
    this.root = this.rebuild();
  }

  /** Keep all editing and confirmation inside this overlay. Host dialogs would wait on it. */
  private editFile(row: SettingsFileRow): void {
    if (!this.model.setFile) return;
    this.saved = false;
    this.error = undefined;
    const raw = editValue(row);
    if (row.options?.length) {
      this.editor = { row, choice: Math.max(0, row.options.indexOf(raw)) };
    } else {
      const input = new this.kit.Input();
      input.focused = true;
      input.setValue(terminalText(raw));
      input.onEscape = () => this.cancelEdit();
      input.onSubmit = (value) => this.submitFile(row, value);
      this.editor = { row, input, choice: 0 };
    }
    this.root = this.rebuild();
  }

  private submitFile(row: SettingsFileRow, value: string | undefined): void {
    if (!this.model.setFile) return;
    if (!row.risky) { this.saveFile(row, value); return; }
    this.pending = { row, value };
    this.saved = false;
    this.error = undefined;
    this.root = this.rebuild();
  }

  private saveFile(row: SettingsFileRow, value: string | undefined): void {
    this.pending = undefined; // a failed save must be confirmed again, but keeps the draft
    this.saved = false;
    void this.apply(() => this.model.setFile!(row.key, value));
  }

  private async activate(id: SwitchId): Promise<void> {
    if (this.busy) return;
    if (id === "mode" || id === "sessionMode") {
      const target = modeTarget(id, this.view, this.model);
      const menu = new ModeMenu(this.kit, this.theme, target);
      menu.onSelect = (mode, confirmed) => { this.menu = undefined; void this.apply(() => target.save(mode, confirmed)); };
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
    try {
      await change();
      this.view = await this.model.view();
      this.editor = undefined;
      this.saved = this.tab === 1;
      this.error = undefined;
    } catch (error) { this.error = error instanceof Error ? error.message : String(error); }
    finally { this.busy = false; }
    this.root = this.rebuild();
    this.tui.requestRender?.();
  }

  private filePage(root: Box, tabs: string): void {
    const { kit, theme, editor } = this;
    const width = Math.max(1, (this.width > 0 ? this.width : 80) - 2);
    let room = this.tui.terminal?.rows ?? 24;
    // Leave space for either the confirmation keys or a selection and its scroll indicator.
    const confirm = t("settings.file.confirm");
    const height = (value: string) => kit.wrapTextWithAnsi(value, width).length;
    const reserved = this.pending ? height(confirm) : 2;
    const note = (value: string, color: string, lines = 1) => {
      const limit = Math.min(lines, room - reserved);
      if (limit < 1) return;
      const wrapped = kit.wrapTextWithAnsi(value, width);
      const shown = wrapped.slice(0, limit);
      if (wrapped.length > limit) shown[limit - 1] = kit.truncateToWidth(shown[limit - 1] + "…", width, "…");
      root.addChild(new kit.Text(paint(theme, color, shown.join("\n")), 0, 0));
      room -= shown.length;
    };
    if (room >= 16) note(strong(theme, t("settings.title")), "accent");
    if (room >= 10) note(kit.visibleWidth(tabs) <= width ? tabs : `[${t("settings.tab.file")}]`, "accent");
    const notice = t(this.saved ? "settings.file.saved" : "settings.file.title");
    if (this.pending) {
      const warning = t("settings.file.risk");
      // On a short terminal, prioritize the proposed change over the repeated page notice.
      if (height(notice) + height(warning) + 2 + reserved <= room) note(notice, "warning", room);
      note(warning, "warning", Math.max(1, room - reserved - 2));
      note(safe(proposed(this.pending.row, this.pending.value)), "accent", room);
      root.addChild(new kit.Text(paint(theme, "warning", confirm), 0, 0));
      return;
    }
    if (!this.model.setFile) note(t("settings.file.readOnly"), "muted", 3);
    else note(notice, this.saved ? "success" : "warning", 4);
    if (this.error) note(safe(this.error), "error", 3);
    if (editor) {
      const { row, input } = editor;
      note(`${safe(row.key)} · ${safe(row.gloss)}`, "accent", 2);
      if (input) {
        note(t("settings.file.input"), "muted");
        note(t("settings.file.inputHint"), "dim", 2);
        root.addChild(input);
        return;
      }
      note(t("settings.modeMenu.hint"), "dim", 2);
      const items = fileChoices(row).map((label, index) => ({ value: String(index), label: safe(label) }));
      const list = new kit.SelectList(items, Math.max(1, room - 1), listTheme(theme));
      list.setSelectedIndex(editor.choice);
      list.onSelectionChange = (item) => { editor.choice = Number(item.value); };
      // The optional last item is reset, not an empty or user-supplied value.
      list.onSelect = (item) => this.submitFile(row, row.options?.[Number(item.value)]);
      list.onCancel = () => this.cancelEdit();
      this.list = list;
      root.addChild(list);
      return;
    }
    const rows = this.view.file;
    if (!rows.length) { note(t("settings.file.none"), "muted"); return; }
    if (this.model.setFile) note(t(room < 6 && width < 45 ? "settings.file.compact" : "settings.file.hint"), "dim", 3);
    const current = rows.find((row) => row.key === this.fileKey) ?? rows[0];
    this.fileKey = current.key;
    // SelectList hides descriptions on narrow screens. Keep key and value in its primary column.
    const keys = rows.map((row) => `${row.fromFlag ? "* " : ""}${safe(row.key)}`);
    const widest = keys.reduce((max, key) => Math.max(max, kit.visibleWidth(key)), 0);
    const keyWidth = Math.max(1, Math.min(widest, Math.floor((width - 6) * 0.6)));
    const items = rows.map((row, index) => {
      const key = kit.truncateToWidth(keys[index], keyWidth, "…");
      const gap = " ".repeat(keyWidth - kit.visibleWidth(key) + 2);
      return { value: String(index), label: `${key}${gap}${safe(row.value)}` };
    });
    const detail = new kit.Text("", 0, 0);
    const describe = (row: SettingsFileRow) => {
      this.fileKey = row.key;
      const line = `${safe(row.key)}: ${safe(row.gloss)}`;
      detail.setText(paint(theme, "muted", kit.truncateToWidth(line, width)));
      this.cached = undefined;
    };
    const list = new kit.SelectList(items, Math.max(1, room - 2), listTheme(theme));
    list.setSelectedIndex(rows.indexOf(current));
    describe(current);
    list.onSelectionChange = (item) => describe(rows[Number(item.value)]);
    list.onSelect = (item) => this.editFile(rows[Number(item.value)]);
    list.onCancel = () => this.done();
    this.list = list;
    root.addChild(list);
    if (room >= 3) root.addChild(detail);
  }

  private rebuild(): Box {
    const { kit, theme } = this;
    const root = new kit.Box(1, 0);
    this.list = undefined;
    this.cached = undefined;
    const tabs = [t("settings.tab.switches"), t("settings.tab.file")].map((label, index) => (index === this.tab ? paint(theme, "accent", `[${label}]`) : paint(theme, "dim", ` ${label} `))).join(" ");
    if (this.tab === 1) { this.filePage(root, tabs); return root; }
    const text = (value: string) => new kit.Text(value, 0, 0); // The surrounding box already adds padding.
    root.addChild(text(strong(theme, paint(theme, "accent", safe(t("settings.title"))))));
    root.addChild(text(safe(effectiveMode(this.view))));
    root.addChild(text(tabs));
    root.addChild(text(paint(theme, "dim", safe(t("settings.hint")))));
    if (this.error) root.addChild(text(paint(theme, "error", safe(this.error))));
    root.addChild(text(""));
    if (this.menu) {
      root.addChild(this.menu);
    } else {
      const rows = switchRows(this.view, !!this.model.setSessionMode);
      const items = rows.map((row) => ({
        value: row.id, label: row.label,
        description: row.id === "sessionMode" ? `${row.value} · ${row.source}` : row.value,
      }));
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
      this.list = list;
      root.addChild(list);
      root.addChild(text(""));
      root.addChild(detail);
    }
    return root;
  }
}

async function loadKit(): Promise<Kit | undefined> {
  try { return (await import("@earendil-works/pi-tui")) as unknown as Kit; } catch { return undefined; }
}

function summary(view: SettingsView): string {
  return [
    t("settings.summary.header"),
    effectiveMode(view),
    ...switchRows(view).map((row) => `${row.label}：${row.value}（${row.source}）`),
    "",
    t("settings.summary.file", { lines: view.file.map((row) => `${row.key}=${row.value}`).join(", ") }),
    "",
    t("settings.summary.howto", { config: view.configPath }),
  ].join("\n");
}

/** Dialog cancellation is never a reset. Only the explicit reset choice passes undefined to the model. */
async function fileDialog(ctx: CtxLike, model: SettingsModel, row: SettingsFileRow): Promise<void> {
  if (!model.setFile) return;
  const prompt = `${row.key} = ${safe(row.value)} · ${row.gloss} · ${t("settings.file.title")}`;
  for (;;) {
    let value: string | undefined;
    const choice = row.options?.length || row.fromFlag ? await selectChoice(ctx, prompt, fileChoices(row)) : t("settings.file.edit");
    if (choice === undefined) return;
    if (choice !== t("settings.file.reset")) {
      if (row.options?.length) value = choice;
      else {
        if (!ctx.ui.input) { notify(ctx, t("settings.file.noInput"), "warning"); return; }
        value = await ctx.ui.input(terminalText(`${prompt} · ${t("settings.file.input")}`), terminalText(editValue(row)));
        if (typeof value !== "string") return;
      }
    }
    if (row.risky && !(await confirmAction(ctx, t("settings.file.risk"), `${proposed(row, value)}\n${t("settings.file.title")}`))) return;
    try { await model.setFile(row.key, value); }
    catch (error) { notify(ctx, error instanceof Error ? error.message : String(error), "warning"); continue; }
    const updated = (await model.view()).file.find((item) => item.key === row.key);
    const preview = updated ? `${row.key} = ${updated.value} · ` : "";
    notify(ctx, preview + t("settings.file.saved"));
    return;
  }
}

/** RPC and other clients with dialogs but no custom components: pick a setting, then a value. */
async function dialogFlow(ctx: CtxLike, model: SettingsModel, view: SettingsView): Promise<void> {
  const rows = switchRows(view, !!model.setSessionMode);
  const files = model.setFile ? view.file : [];
  const title = `${t("settings.title")} · ${effectiveMode(view)}`;
  const picked = await selectChoice(ctx, title, [...rows.map((row) => row.label), ...files.map((row) => row.key)]);
  try {
    const file = files.find((candidate) => candidate.key === picked);
    if (file) return await fileDialog(ctx, model, file);
    const row = rows.find((candidate) => candidate.label === picked);
    if (!row) return;
    let value: string | undefined;
    if (row.id === "enabled") {
      const on = t("settings.value.on");
      value = await selectChoice(ctx, t("settings.pickValue", { name: row.label }), [on, t("settings.value.off")]);
      if (value) await model.setEnabled(value === on);
    } else if (row.id === "mode" || row.id === "sessionMode") {
      const target = modeTarget(row.id, view, model);
      const labels = [...MODES.map(modeLabel), target.defaultLabel];
      const prompt = `${t("settings.pickValue", { name: row.label })} · ${row.value} · ${row.source} · ${target.defaultLabel} → ${modeLabel(target.inherited)}`;
      value = await selectChoice(ctx, prompt, labels);
      if (!value) return;
      const mode = value === target.defaultLabel ? undefined : MODES[labels.indexOf(value)];
      const direct = target.requiresConfirmation(mode);
      if (direct && !(await confirmAction(ctx, `${row.label} · ${t("mode.directTitle")}`, `${value}\n${t("mode.directConfirm")}`))) {
        notify(ctx, `${row.label} · ${t("mode.kept", { mode: target.current, name: t(`mode.name.${target.current}`) })}`);
        return;
      }
      await target.save(mode, direct);
      const updated = await model.view();
      notify(ctx, `${t("settings.applied", { name: row.label, value })}\n${effectiveMode(updated)}`);
      return;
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
  if (ctx.mode !== "print" && hasUI(ctx)) return dialogFlow(ctx, model, view);
  notify(ctx, summary(view));
}
