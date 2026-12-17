import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { OperationMode, Settings, Storage } from "./types.ts";
import { canonicalLang, detectLang, type Lang } from "./i18n.ts";
import { exists, Mutex, readContent } from "./util.ts";
import { StoreFiles } from "./store-fs.ts";
import { metadata } from "./store-lock.ts";
import { parseOptions, type OptionKey } from "./settings-options.ts";

export const STATE_DIR_NAME = "workspace-history-for-pi";
export const SETTINGS_KEY = "workspaceHistoryForPi";

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  mode: "readonly",
  gitActions: false,
  treeRestore: false,
  fileRestore: true,
  undoDefault: "ask",
  protectUserChanges: false,
  projects: [],
  rootFiles: [],
  maxFileBytes: 16 * 1024 * 1024,
  maxTurnBytes: 64 * 1024 * 1024,
  maxPathsPerTurn: 4096,
  turnTimeoutMs: 60000,
  maxGitOutputBytes: 16 * 1024 * 1024,
  maxStoreBytes: 512 * 1024 * 1024,
  maxStateBytes: 512 * 1024 * 1024,
  untrackedFiles: "no",
  gitTimeoutMs: 30000,
  retainSessions: 3,
  maxConcurrency: 8,
  log: false,
};

/** Normalize the 0.2.0 mode names on input. Only canonical names reach the runtime. */
const MODE_ALIASES: ReadonlyMap<string, OperationMode> = new Map([
  ["readonly", "readonly"], ["observer", "readonly"],
  ["review", "review"], ["restore", "review"],
  ["direct", "direct"], ["legacy", "direct"],
]);

export function canonicalMode(value: unknown): OperationMode | undefined {
  return typeof value === "string" ? MODE_ALIASES.get(value.toLowerCase()) : undefined;
}

function mergeSettings(raw: unknown): Settings {
  const out: Settings = { ...DEFAULT_SETTINGS };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const o = raw as Record<string, unknown>;
  if (typeof o.enabled === "boolean") out.enabled = o.enabled;
  const mode = canonicalMode(o.mode);
  if (mode) out.mode = mode;
  // Accept grouped policy names too. Existing flat settings win when both are present.
  const group = (key: string) => {
    const value = o[key];
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  };
  const undo = group("undo"), capture = group("capture"), tree = group("tree");
  const nested = { undoDefault: undo.defaultAction, fileRestore: undo.allowFileRestore,
    conversationRestore: undo.allowConversationRestore, treeRestore: tree.restoreFiles,
    projects: capture.projects, protectUserChanges: capture.protectUserChanges, untrackedFiles: capture.untrackedFiles };
  Object.assign(out, parseOptions({ ...Object.fromEntries(Object.entries(nested).filter(([, v]) => v !== undefined)), ...o }));
  const language = canonicalLang(o.language);
  if (language) out.language = language;
  return out;
}

async function readJson(p: string): Promise<Record<string, unknown>> {
  const file = await readContent(p, 1024 * 1024);
  if (file.kind === "absent") return {};
  if (file.kind !== "file") throw new Error(`Refusing linked configuration: ${p}`);
  const data: unknown = JSON.parse(file.data.toString("utf8"));
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error(`Invalid configuration: ${p}`);
  return data as Record<string, unknown>;
}

export interface StorageContext {
  /** Read workspace settings only after Pi has established project trust. */
  trusted: boolean;
}

/**
 * Reuse an existing state directory so a workspace keeps one set of locks and leases.
 * For a new store, prefer .agents/state when .agents exists; otherwise use
 * <configDirName>/agent/state. Never accept a caller-supplied state directory.
 */
export async function resolveStorage(
  workspaceRoot: string,
  configDirName: string,
  ctx: StorageContext,
): Promise<Storage> {
  if (!configDirName || configDirName === "." || configDirName === ".." || path.basename(configDirName) !== configDirName) throw new Error("Invalid config dir");
  const checkParents = async (dir: string) => {
    let current = workspaceRoot;
    for (const part of path.relative(workspaceRoot, dir).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      try { const st = await fs.lstat(current); if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`Unsafe state/config directory: ${current}`); }
      catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") break; throw e; }
    }
  };
  const settingsFile = path.join(workspaceRoot, configDirName, "settings.json");
  if (ctx.trusted) await checkParents(path.dirname(settingsFile));
  const projectSettings = ctx.trusted ? await readJson(settingsFile) : {};
  const settings = mergeSettings(projectSettings[SETTINGS_KEY]);

  const agents = path.join(workspaceRoot, ".agents", "state", STATE_DIR_NAME);
  const fallback = path.join(workspaceRoot, configDirName, "agent", "state", STATE_DIR_NAME);
  await checkParents(agents); await checkParents(fallback);
  const [hadAgents, hadFallback] = await Promise.all([exists(agents), exists(fallback)]);
  if (hadAgents && hadFallback) throw new Error("Two workspace history state directories exist; resolve offline before writing");
  // Do not split the writer lock/lease namespace just because .agents/ appeared mid-session.
  const stateDir = hadAgents ? agents : hadFallback ? fallback : await exists(path.join(workspaceRoot, ".agents")) ? agents : fallback;
  return {
    stateDir,
    configPath: path.join(stateDir, "config.json"),
    settings,
    available: true,
  };
}

/** Create a self-ignoring state directory. Refuse to overwrite an existing, different ignore rule. */
export async function ensureStateDir(stateDir: string): Promise<void> {
  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
  const gi = path.join(stateDir, ".gitignore");
  try { await fs.writeFile(gi, "*\n", { flag: "wx", mode: 0o600 }); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    const existing = await readContent(gi, 1024);
    if (existing.kind !== "file" || existing.data.toString("utf8").trim() !== "*") throw new Error("State directory is not self-ignored");
  }
}

async function readConfig(configPath: string): Promise<Record<string, unknown>> {
  return readJson(configPath);
}

export async function readEnabledFlag(configPath: string): Promise<boolean | undefined> {
  const data = await readConfig(configPath);
  return typeof data.enabled === "boolean" ? data.enabled : undefined;
}

export async function readLanguageFlag(configPath: string): Promise<Lang | undefined> {
  const data = await readConfig(configPath);
  return canonicalLang(data.language);
}

/** Prefer the local override, then the workspace language, then the system locale. */
export async function resolveLanguage(storage: Storage): Promise<Lang> {
  const flag = await readLanguageFlag(storage.configPath);
  if (flag) return flag;
  if (storage.settings.language) return storage.settings.language;
  return detectLang();
}

const CONFIG_MUTEX = new Mutex();

async function writeConfig(storage: Storage, patch: Record<string, unknown>): Promise<void> {
  return CONFIG_MUTEX.run(async () => {
    await ensureStateDir(storage.stateDir);
    const next: Record<string, unknown> = { ...await readConfig(storage.configPath) };
    for (const [key, value] of Object.entries(patch)) {
      // An undefined value clears a flag, so it falls back to settings.json again.
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    next.updatedAt = new Date().toISOString();
    const files = new StoreFiles(storage.stateDir, undefined, storage.settings.maxStateBytes);
    const json = `${JSON.stringify(next, null, 2)}\n`;
    const size = Buffer.byteLength(json);
    if (size > 1024 * 1024) throw new Error("config.json exceeds 1 MiB");
    // Keep enough headroom for this save and another atomic replacement (including reset).
    if (typeof patch.maxStateBytes === "number") {
      const minimum = await files.stateUsage() + 2 * size + 1024;
      if (patch.maxStateBytes < minimum) throw new Error(`maxStateBytes ≥ ${minimum}`);
    }
    await files.replace(storage.configPath, json);
  });
}

/** Read the default and its revision together; older config files have no revision. */
export async function readModePolicy(configPath: string): Promise<{ mode?: OperationMode; epoch?: string }> {
  const data = await readConfig(configPath);
  if (data.modeEpoch !== undefined && typeof data.modeEpoch !== "string") throw new Error("Invalid mode epoch");
  return { mode: canonicalMode(data.mode), epoch: data.modeEpoch };
}

export async function readModeFlag(configPath: string): Promise<OperationMode | undefined> {
  return (await readModePolicy(configPath)).mode;
}

export async function setModeFlag(storage: Storage, mode: OperationMode | undefined): Promise<string> {
  const modeEpoch = randomUUID();
  await writeConfig(storage, { mode, modeEpoch });
  return modeEpoch;
}

/** Advanced overrides share config.json with the live switches but take effect on reload. */
export async function readOptions(configPath: string): Promise<Partial<Settings>> {
  return parseOptions(await readConfig(configPath), true);
}

export async function setOption(storage: Storage, key: OptionKey, value: Settings[OptionKey]): Promise<void> {
  await writeConfig(storage, { [key]: value });
}

/** Apply the mode flag written by /workspace-history settings on top of the settings.json value. */
export async function applyModeFlag(storage: Storage): Promise<string | undefined> {
  const { mode, epoch } = await readModePolicy(storage.configPath);
  if (mode) storage.settings.mode = mode;
  return epoch;
}

/** Read both fields from the same atomic config snapshot. Old files have no epoch. */
export async function recordingPolicy(storage: Storage): Promise<{ enabled: boolean; epoch?: string }> {
  const data = await readConfig(storage.configPath);
  if (data.recordingEpoch !== undefined && typeof data.recordingEpoch !== "string") throw new Error("Invalid recording epoch");
  return {
    enabled: typeof data.enabled === "boolean" ? data.enabled : storage.settings.enabled,
    epoch: data.recordingEpoch,
  };
}

export async function isFeatureEnabled(storage: Storage): Promise<boolean> {
  return (await recordingPolicy(storage)).enabled;
}

export async function setEnabledFlag(storage: Storage, enabled: boolean): Promise<void> {
  // Serialize revocation with blob and turn publication, including across Pi processes.
  const files = new StoreFiles(storage.stateDir, undefined, storage.settings.maxStateBytes);
  await metadata(files, () => writeConfig(storage, { enabled, recordingEpoch: randomUUID() }));
}

export async function setLanguageFlag(storage: Storage, language: Lang): Promise<void> {
  await writeConfig(storage, { language });
}
