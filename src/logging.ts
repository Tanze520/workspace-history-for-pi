import { promises as fs } from "node:fs";
import path from "node:path";
import { nowIso } from "./util.ts";

let logFile: string | null = null;

/** settings.log 为 true 时才写日志；否则完全 no-op */
export function configureLog(stateDir: string | undefined, enabled: boolean): void {
  logFile = enabled && stateDir ? path.join(stateDir, "logs", "workspace-history.log") : null;
}

export async function log(message: string): Promise<void> {
  if (!logFile) return;
  try {
    await fs.mkdir(path.dirname(logFile), { recursive: true });
    await fs.appendFile(logFile, `[${nowIso()}] ${message}\n`, "utf8");
  } catch {
    // 日志失败不影响主流程
  }
}

export function logSyncSafe(message: string): void {
  void log(message);
}
