import { t } from "./i18n.ts";
import type { Settings } from "./types.ts";
import type { SettingsFileRow } from "./settings-ui.ts";
import { formatBytes } from "./util.ts";

export type OptionKey = Exclude<keyof Settings, "enabled" | "mode" | "language">;
const MiB = 2 ** 20;
/** Keep the editor and the loader on the same allowlist. Numbers are inclusive upper bounds. */
const schema = {
  treeRestore: "bool", gitActions: "bool", untrackedFiles: ["no", "agent", "normal", "all"], log: "bool",
  fileRestore: "bool", conversationRestore: "bool", undoDefault: ["ask", "files", "conversation", "both"],
  protectUserChanges: "bool", projects: "paths", rootFiles: "paths",
  retainSessions: Number.MAX_SAFE_INTEGER, maxConcurrency: 16, maxFileBytes: 128 * MiB, maxTurnBytes: 512 * MiB,
  maxPathsPerTurn: 100000, turnTimeoutMs: 300000, gitTimeoutMs: 300000, maxGitOutputBytes: 64 * MiB,
  maxStoreBytes: 32768 * MiB, maxStateBytes: 32768 * MiB,
} as const satisfies Record<OptionKey, number | "paths" | "bool" | readonly string[]>;
const keys = Object.keys(schema) as OptionKey[];

function validate(key: OptionKey, value: unknown, strict: boolean): Settings[OptionKey] {
  const kind = schema[key];
  if (typeof kind === "number") {
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0 && (!strict || value <= kind)) return Math.min(kind, value);
  } else if (kind === "bool") {
    if (typeof value === "boolean") return value;
  } else if (kind === "paths") {
    if (Array.isArray(value) && value.every((p) => typeof p === "string" && p.length && !/[\x00-\x1f]/.test(p))) return [...new Set<string>(value)];
  } else if (typeof value === "string" && (kind as readonly string[]).includes(value)) return value as Settings[OptionKey];
  // A malformed allowlist must never silently turn into an unrestricted project selection.
  if (strict || kind === "paths") throw new Error(`${key}: ${typeof kind === "number" ? `1 … ${kind}` : kind === "paths" ? '["path", …]' : kind === "bool" ? 'true / false' : kind.join(" / ")}`);
  return undefined;
}

export function parseOptions(raw: Record<string, unknown>, strict = false): Partial<Settings> {
  const result: Partial<Settings> = {};
  for (const key of keys) {
    if (!Object.hasOwn(raw, key)) continue;
    const value = validate(key, raw[key], strict);
    if (value !== undefined) Object.assign(result, { [key]: value });
  }
  return result;
}

export function parseOption(name: string, input: string | undefined): { key: OptionKey; value: Settings[OptionKey] } {
  const key = keys.find((k) => k === name);
  if (!key) throw new Error(`Unknown setting: ${name}`);
  if (input === undefined) return { key, value: undefined };
  const kind = schema[key], raw = input.trim();
  let value: unknown = raw;
  if (kind === "bool" && /^(true|false)$/.test(raw)) value = raw === "true";
  if (typeof kind === "number" && /^\d+$/.test(raw)) value = Number(raw);
  if (kind === "paths") {
    try { value = JSON.parse(raw); } catch { throw new Error(`${key}: ["path1", "path2"]`); }
  }
  return { key, value: validate(key, value, true) };
}

export function optionRows(project: Settings, flags: Partial<Settings>): SettingsFileRow[] {
  const settings = { ...project, ...flags };
  return keys.map((key) => {
    const kind = schema[key];
    const val = key === "conversationRestore" ? settings.conversationRestore ?? settings.treeRestore : settings[key];
    const raw = Array.isArray(val) ? JSON.stringify(val) : String(val);
    const value = typeof val === "number" && key.endsWith("Bytes") ? formatBytes(val) :
      Array.isArray(val) && !val.length ? t("settings.file.none") : raw;
    const hint = kind === "paths" ? ' · ["path", …]' : typeof kind === "number" ? ` · 1…${kind}` : "";
    return { key, value, raw, gloss: t(`settings.file.${key}`) + hint,
      fromFlag: Object.hasOwn(flags, key), options: kind === "bool" ? ["false", "true"] : Array.isArray(kind) ? [...kind] : undefined,
      risky: ["treeRestore", "gitActions", "conversationRestore", "fileRestore", "undoDefault", "protectUserChanges", "projects", "rootFiles", "untrackedFiles", "retainSessions"].includes(key) };
  });
}
