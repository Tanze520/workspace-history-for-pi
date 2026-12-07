import { constants, promises as fs } from "node:fs";
import path from "node:path";
import { nowIso } from "./util.ts";

let logFile: string | null = null;

/** settings.log 为 true 时才写日志；否则完全 no-op */
export function configureLog(stateDir: string | undefined, enabled: boolean): void {
  logFile = enabled && stateDir ? path.join(stateDir, "logs", "workspace-history.log") : null;
}

export async function log(message: string): Promise<void> {
  const file = logFile;
  if (!file) return;
  try {
    const dir = path.dirname(file);
    const root = path.dirname(dir);
    if (await fs.realpath(root) !== root) return;
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    if (await fs.realpath(dir) !== dir) return;
    const line = Buffer.from(`[${nowIso()}] ${message.slice(0, 4096)}\n`);
    const h = await fs.open(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0), 0o600);
    try {
      const st = await h.stat();
      if (st.isFile() && st.nlink === 1 && st.size + line.length <= 1024 * 1024) await h.writeFile(line);
    } finally { await h.close(); }
  } catch {
    // 日志失败不影响主流程
  }
}

export function logSyncSafe(message: string): void {
  void log(message);
}
