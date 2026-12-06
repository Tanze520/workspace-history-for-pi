import { promises as fs } from "node:fs";
import path from "node:path";
import { ensureStateDir } from "./config.ts";
import type { GitActionResult, Ref, RestoreJournal, TurnRecord } from "./types.ts";
import { atomicWrite, deflate, exists, inflate, nowIso, sha256 } from "./util.ts";

/**
 * 存储布局（全部位于项目根目录下的状态目录）：
 *   objects/<sha256[0:2]>/<sha256>       内容寻址 blob（索引快照为压缩后内容）
 *   sessions/<sessionId>/turns.jsonl     每轮记录
 *   sessions/<sessionId>/restore-journal.json
 *   sessions/<sessionId>/git-actions-journal.jsonl
 *   sessions/<sessionId>/rescue/<时间>/
 */
export class Store {
  readonly objectsDir: string;
  readonly sessionDir: string;
  readonly turnsPath: string;
  readonly journalPath: string;
  readonly actionsPath: string;
  readonly stateDir: string;
  readonly sessionId: string;

  constructor(stateDir: string, sessionId: string) {
    this.stateDir = stateDir;
    this.sessionId = sessionId;
    this.objectsDir = path.join(stateDir, "objects");
    this.sessionDir = path.join(stateDir, "sessions", sessionId);
    this.turnsPath = path.join(this.sessionDir, "turns.jsonl");
    this.journalPath = path.join(this.sessionDir, "restore-journal.json");
    this.actionsPath = path.join(this.sessionDir, "git-actions-journal.jsonl");
  }

  private blobPath(sha: string): string {
    return path.join(this.objectsDir, sha.slice(0, 2), sha);
  }

  async init(): Promise<void> {
    await ensureStateDir(this.stateDir);
    await fs.mkdir(this.objectsDir, { recursive: true });
    await fs.mkdir(this.sessionDir, { recursive: true });
    await fs.writeFile(path.join(this.sessionDir, "started-at"), nowIso(), "utf8").catch(() => undefined);
  }

  async putBlob(data: Buffer): Promise<Ref> {
    const sha = sha256(data);
    const file = this.blobPath(sha);
    if (!(await exists(file))) await atomicWrite(file, data);
    return { sha256: sha, size: data.length };
  }

  async getBlob(ref: Ref): Promise<Buffer> {
    return fs.readFile(this.blobPath(ref.sha256));
  }

  async blobExists(ref: Ref): Promise<boolean> {
    return exists(this.blobPath(ref.sha256));
  }

  async putCompressed(data: Buffer): Promise<Ref> {
    return this.putBlob(await deflate(data));
  }

  async getCompressed(ref: Ref): Promise<Buffer> {
    return inflate(await this.getBlob(ref));
  }

  async appendTurn(turn: TurnRecord): Promise<void> {
    await fs.appendFile(this.turnsPath, `${JSON.stringify(turn)}\n`, "utf8");
  }

  async loadTurns(): Promise<TurnRecord[]> {
    let text = "";
    try {
      text = await fs.readFile(this.turnsPath, "utf8");
    } catch {
      return [];
    }
    const out: TurnRecord[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const t = JSON.parse(line) as TurnRecord;
        if (t && typeof t === "object" && typeof t.id === "string" && Array.isArray(t.projects)) out.push(t);
      } catch {
        // 跳过损坏的行
      }
    }
    return out;
  }

  async readJournal(): Promise<RestoreJournal | null> {
    try {
      const text = await fs.readFile(this.journalPath, "utf8");
      const j = JSON.parse(text) as RestoreJournal;
      return j && Array.isArray(j.ops) ? j : null;
    } catch {
      return null;
    }
  }

  async writeJournal(j: RestoreJournal): Promise<void> {
    await atomicWrite(this.journalPath, Buffer.from(JSON.stringify(j), "utf8"));
  }

  async clearJournal(): Promise<void> {
    await fs.rm(this.journalPath, { force: true }).catch(() => undefined);
  }

  async appendAction(record: GitActionResult & { project: string; at: string }): Promise<void> {
    await fs.appendFile(this.actionsPath, `${JSON.stringify(record)}\n`, "utf8").catch(() => undefined);
  }

  async makeRescueDir(): Promise<string> {
    const dir = path.join(this.sessionDir, "rescue", nowIso().replace(/[:.]/g, "-"));
    await fs.mkdir(dir, { recursive: true });
    return dir;
  }

  /** 保留最近 retain 个会话目录（含当前），删除其余；返回被删目录 */
  async cleanupOldSessions(retain: number): Promise<string[]> {
    const root = path.join(this.stateDir, "sessions");
    const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    const dirs: Array<{ name: string; mtime: number }> = [];
    for (const e of entries) {
      if (!e.isDirectory() || e.name === this.sessionId) continue;
      const p = path.join(root, e.name);
      const st = await fs.stat(p).catch(() => null);
      if (st) dirs.push({ name: e.name, mtime: st.mtimeMs });
    }
    dirs.sort((a, b) => b.mtime - a.mtime);
    const removed: string[] = [];
    for (const d of dirs.slice(Math.max(0, retain - 1))) {
      await fs.rm(path.join(root, d.name), { recursive: true, force: true }).catch(() => undefined);
      removed.push(d.name);
    }
    return removed;
  }
}
