import { promises as fs } from "node:fs";
import path from "node:path";
import type { OperationMode, Settings, Storage } from "./types.ts";
import { detectLang, isLang, type Lang } from "./i18n.ts";
import { exists, Mutex, readContent } from "./util.ts";
import { StoreFiles } from "./store-fs.ts";

export const STATE_DIR_NAME = "workspace-history-for-pi";
export const SETTINGS_KEY = "workspaceHistoryForPi";

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  mode: "readonly",
  shortCommands: false,
  gitActions: false,
  treeRestore: false,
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

/** Current names first; observer/restore/legacy are the 0.2.0 aliases. Unknown values are not a mode. */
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
  if (typeof o.shortCommands === "boolean") out.shortCommands = o.shortCommands;
  if (typeof o.gitActions === "boolean") out.gitActions = o.gitActions;
  if (typeof o.treeRestore === "boolean") out.treeRestore = o.treeRestore;
  if (Array.isArray(o.rootFiles) && o.rootFiles.every((s) => typeof s === "string")) out.rootFiles = [...new Set(o.rootFiles as string[])];
  const limits = { maxFileBytes: 128 * 2**20, maxTurnBytes: 512 * 2**20, maxPathsPerTurn: 100000, turnTimeoutMs: 300000, maxGitOutputBytes: 64 * 2**20, maxStoreBytes: 32 * 2**30, maxStateBytes: 32 * 2**30 };
  for (const key of Object.keys(limits) as Array<keyof typeof limits>) {
    const value = o[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) out[key] = Math.min(value, limits[key]);
  }
  if (o.untrackedFiles === "all" || o.untrackedFiles === "normal" || o.untrackedFiles === "no") out.untrackedFiles = o.untrackedFiles;
  if (typeof o.gitTimeoutMs === "number" && Number.isSafeInteger(o.gitTimeoutMs) && o.gitTimeoutMs > 0) out.gitTimeoutMs = Math.min(o.gitTimeoutMs, 300000);
  if (typeof o.retainSessions === "number" && o.retainSessions >= 1) out.retainSessions = Math.floor(o.retainSessions);
  if (typeof o.maxConcurrency === "number" && o.maxConcurrency >= 1) out.maxConcurrency = Math.min(16, Math.floor(o.maxConcurrency));
  if (typeof o.log === "boolean") out.log = o.log;
  if (isLang(o.language)) out.language = o.language;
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
  /** 是否允许读取项目级 .pi/settings.json（pi 1.x 需要项目受信任） */
  trusted: boolean;
}

/**
 * 存储目录：
 * - 根目录有 .agents/ → .agents/state/workspace-history-for-pi/
 * - 否则 → <configDirName>/agent/state/workspace-history-for-pi/
 * - 为保证状态不写出项目根目录，不接受任意 stateDir 覆盖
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

/** 创建存储目录并写入自忽略的 .gitignore（内容 `*`），让项目自己的 git status 看不到它 */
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
  return isLang(data.language) ? data.language : undefined;
}

/** 语言优先级：config.json（命令） > settings.json > 系统区域 > 默认中文 */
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
    await files.replace(storage.configPath, `${JSON.stringify(next, null, 2)}\n`);
  });
}

/** 模式优先级：config.json（/workspace-history settings 写入） > settings.json 的 mode > 默认 readonly */
export async function readModeFlag(configPath: string): Promise<OperationMode | undefined> {
  return canonicalMode((await readConfig(configPath)).mode);
}

export async function setModeFlag(storage: Storage, mode: OperationMode | undefined): Promise<void> {
  await writeConfig(storage, { mode });
}

/** Apply the mode flag written by /workspace-history settings on top of the settings.json value. */
export async function applyModeFlag(storage: Storage): Promise<void> {
  const flag = await readModeFlag(storage.configPath);
  if (flag) storage.settings.mode = flag;
}

export async function isFeatureEnabled(storage: Storage): Promise<boolean> {
  const flag = await readEnabledFlag(storage.configPath);
  return flag === undefined ? storage.settings.enabled : flag;
}

export async function setEnabledFlag(storage: Storage, enabled: boolean): Promise<void> {
  await writeConfig(storage, { enabled });
}

export async function setLanguageFlag(storage: Storage, language: Lang): Promise<void> {
  await writeConfig(storage, { language });
}
