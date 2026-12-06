import { promises as fs } from "node:fs";
import path from "node:path";
import type { Settings, Storage } from "./types.ts";
import { detectLang, isLang, type Lang } from "./i18n.ts";
import { exists, mkdirp } from "./util.ts";

export const STATE_DIR_NAME = "workspace-history-for-pi";
export const SETTINGS_KEY = "workspaceHistoryForPi";

export const DEFAULT_SETTINGS: Settings = {
  enabled: true,
  gitActions: true,
  untrackedFiles: "all",
  gitTimeoutMs: 30000,
  retainSessions: 3,
  maxConcurrency: 8,
  log: false,
};

function mergeSettings(raw: unknown): Settings {
  const out: Settings = { ...DEFAULT_SETTINGS };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  const o = raw as Record<string, unknown>;
  if (typeof o.enabled === "boolean") out.enabled = o.enabled;
  if (typeof o.gitActions === "boolean") out.gitActions = o.gitActions;
  if (o.untrackedFiles === "all" || o.untrackedFiles === "normal") out.untrackedFiles = o.untrackedFiles;
  if (typeof o.gitTimeoutMs === "number" && o.gitTimeoutMs > 0) out.gitTimeoutMs = o.gitTimeoutMs;
  if (typeof o.retainSessions === "number" && o.retainSessions >= 1) out.retainSessions = Math.floor(o.retainSessions);
  if (typeof o.maxConcurrency === "number" && o.maxConcurrency >= 1) out.maxConcurrency = Math.floor(o.maxConcurrency);
  if (typeof o.log === "boolean") out.log = o.log;
  if (isLang(o.language)) out.language = o.language;
  return out;
}

async function readJson(p: string): Promise<Record<string, unknown>> {
  try {
    const text = await fs.readFile(p, "utf8");
    const data = JSON.parse(text);
    return data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export interface StorageContext {
  /** 是否允许读取项目级 .pi/settings.json（pi 1.x 需要项目受信任） */
  trusted: boolean;
}

/**
 * 存储目录：
 * - 根目录有 .agents/ → .agents/state/workspace-history-for-pi/
 * - 否则 → <configDirName>/agent/state/workspace-history-for-pi/
 * - settings.workspaceHistoryForPi.stateDir 可覆盖（相对 workspaceRoot 或绝对）
 */
export async function resolveStorage(
  workspaceRoot: string,
  configDirName: string,
  ctx: StorageContext,
): Promise<Storage> {
  const settingsFile = path.join(workspaceRoot, configDirName, "settings.json");
  const projectSettings = ctx.trusted ? await readJson(settingsFile) : {};
  const settings = mergeSettings(projectSettings[SETTINGS_KEY]);

  let stateDir: string;
  const rawOverride = (projectSettings[SETTINGS_KEY] as Record<string, unknown> | undefined)?.stateDir;
  if (typeof rawOverride === "string" && rawOverride.trim()) {
    stateDir = path.isAbsolute(rawOverride) ? path.resolve(rawOverride) : path.resolve(workspaceRoot, rawOverride);
  } else if (await exists(path.join(workspaceRoot, ".agents"))) {
    stateDir = path.join(workspaceRoot, ".agents", "state", STATE_DIR_NAME);
  } else {
    stateDir = path.join(workspaceRoot, configDirName, "agent", "state", STATE_DIR_NAME);
  }
  return {
    stateDir,
    configPath: path.join(stateDir, "config.json"),
    settings,
    available: true,
  };
}

/** 创建存储目录并写入自忽略的 .gitignore（内容 `*`），让项目自己的 git status 看不到它 */
export async function ensureStateDir(stateDir: string): Promise<void> {
  await mkdirp(stateDir);
  const gi = path.join(stateDir, ".gitignore");
  if (!(await exists(gi))) {
    await fs.writeFile(gi, "*\n", "utf8").catch(() => undefined);
  }
}

async function readConfig(configPath: string): Promise<Record<string, unknown>> {
  if (!(await exists(configPath))) return {};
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

async function writeConfig(storage: Storage, patch: Record<string, unknown>): Promise<void> {
  await ensureStateDir(storage.stateDir);
  const data = await readConfig(storage.configPath);
  const next = { ...data, ...patch, updatedAt: new Date().toISOString() };
  const tmp = `${storage.configPath}.tmp-${process.pid}`;
  await fs.writeFile(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  await fs.rename(tmp, storage.configPath);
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
