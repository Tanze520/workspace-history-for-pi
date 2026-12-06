import { GitRunner, parseIndexEntries } from "./git.ts";
import type { Store } from "./store.ts";
import type { Content, FileChange, HeadInfo, Project, ProjectTurn, Scope, Settings, TurnRecord } from "./types.ts";
import { t } from "./i18n.ts";
import { isBinary, mapLimit, nowIso, randomId, readContent, safeJoin, sha256, type ReadContent } from "./util.ts";

export interface ContentInfo {
  content: Content;
  type: "file" | "symlink";
  mode?: number;
  binary: boolean;
}

interface ProjectBefore {
  project: Project;
  head: HeadInfo;
  indexRaw: Buffer;
  indexFp: string;
  stashSha: string | null;
  d0: Map<string, ContentInfo>;
}

export interface SettleInput {
  seq: number;
  sessionId: string;
  prompt: string;
  userEntryId: string;
  beforeLeafId: string;
  finalLeafId: string;
}

function pathsOf(entry: { path: string; origPath?: string }): string[] {
  return entry.origPath ? [entry.path, entry.origPath] : [entry.path];
}

const ABSENT: ContentInfo = { content: null, type: "file", binary: false };

/** git 的 100644/100755 → 文件权限位；其它（120000 软链、160000 gitlink）返回 undefined */
function gitModeToFileMode(mode: string | undefined): number | undefined {
  if (mode === "100644") return 0o644;
  if (mode === "100755") return 0o755;
  return undefined;
}

/**
 * 每轮记录：开始时观察脏文件集 D0 并保存其内容；结束时观察 D1，候选 = D0 ∪ D1 ∪ headDiff，
 * 对每个候选比较前后内容，只记录有变化的文件。
 */
export class Capture {
  private beforePromise: Promise<{ before: ProjectBefore[] } | null> | null = null;
  private beforeFailed = false;
  private prompt = "";
  private startedAt = "";
  private readonly scope: Scope;
  private readonly git: GitRunner;
  private readonly store: Store;
  private readonly settings: Settings;
  private readonly warn: (message: string) => void;

  constructor(scope: Scope, git: GitRunner, store: Store, settings: Settings, warn: (message: string) => void) {
    this.scope = scope;
    this.git = git;
    this.store = store;
    this.settings = settings;
    this.warn = warn;
  }

  get active(): boolean {
    return this.beforePromise !== null;
  }

  get failed(): boolean {
    return this.beforeFailed;
  }

  get currentPrompt(): string {
    return this.prompt;
  }

  beginBefore(prompt: string): void {
    if (this.beforePromise) return;
    this.beforeFailed = false;
    this.prompt = prompt;
    this.startedAt = nowIso();
    this.beforePromise = this.observeBefore().then(
      (before) => ({ before }),
      (error) => {
        this.beforeFailed = true;
        this.warn(t("capture.beforeFailed", { msg: (error as Error).message }));
        return null;
      },
    );
  }

  async waitBefore(): Promise<void> {
    if (this.beforePromise) await this.beforePromise;
  }

  private async snapshot(root: string, rel: string): Promise<ContentInfo> {
    const abs = safeJoin(root, rel);
    if (!abs) return ABSENT;
    return this.snapshotAbs(abs);
  }

  private async snapshotAbs(abs: string): Promise<ContentInfo> {
    const c: ReadContent = await readContent(abs);
    if (c.kind === "absent") return ABSENT;
    if (c.kind === "symlink") {
      return { content: await this.store.putBlob(Buffer.from(c.target, "utf8")), type: "symlink", binary: false };
    }
    return { content: await this.store.putBlob(c.data), type: "file", mode: c.mode, binary: isBinary(c.data) };
  }

  private async observeBefore(): Promise<ProjectBefore[]> {
    const uf = this.settings.untrackedFiles;
    return mapLimit(this.scope.projects, this.settings.maxConcurrency, async (project) => {
      const entries = await this.git.statusPorcelain(project.root, uf);
      const d0 = new Map<string, ContentInfo>();
      for (const e of entries) {
        for (const p of pathsOf(e)) {
          if (d0.has(p)) continue;
          d0.set(p, await this.snapshot(project.root, p));
        }
      }
      const head = await this.git.headInfo(project.root);
      const indexRaw = await this.git.indexRaw(project.root);
      const stashSha = await this.git.stashSha(project.root);
      return { project, head, indexRaw, indexFp: sha256(indexRaw), stashSha, d0 };
    });
  }

  /** 结束观察；返回 null 表示本轮没有可记录的变化 */
  async settle(input: SettleInput): Promise<TurnRecord | null> {
    const pending = this.beforePromise;
    if (!pending) return null;
    this.beforePromise = null;
    const res = await pending;
    if (!res) return null;
    const before = res.before;

    const uf = this.settings.untrackedFiles;
    const projects = await mapLimit(before, this.settings.maxConcurrency, async (b): Promise<ProjectTurn> => {
      const root = b.project.root;
      const entries1 = await this.git.statusPorcelain(root, uf);
      const headAfter = await this.git.headInfo(root);
      const headMoved = b.head.ref !== headAfter.ref || b.head.sha !== headAfter.sha;
      const headDiff = headMoved && b.head.sha && headAfter.sha ? await this.git.diffNameOnly(root, b.head.sha, headAfter.sha) : [];

      const indexMap = new Map<string, { sha: string; mode: string }>();
      for (const e of parseIndexEntries(b.indexRaw)) {
        if (e.stage === 0 && !indexMap.has(e.path)) indexMap.set(e.path, { sha: e.sha, mode: e.mode });
      }

      const candidates = new Set<string>(b.d0.keys());
      for (const e of entries1) for (const p of pathsOf(e)) candidates.add(p);
      for (const p of headDiff) candidates.add(p);

      const files: FileChange[] = [];
      const unavailablePaths: string[] = [];
      for (const rel of candidates) {
        const cur = await this.snapshot(root, rel);
        const d0Info = b.d0.get(rel);
        let beforeContent: Content;
        let beforeSource: FileChange["beforeSource"];
        let beforeType: "file" | "symlink";
        let modeBefore: number | undefined;
        let binaryBefore = false;
        if (d0Info) {
          beforeContent = d0Info.content;
          beforeSource = "snapshot";
          beforeType = d0Info.type;
          modeBefore = d0Info.mode;
          binaryBefore = d0Info.binary;
        } else if (headMoved) {
          if (b.head.sha) {
            const tree = await this.git.lsTreeMode(root, b.head.sha, rel);
            const buf = tree ? await this.git.catFile(root, `${b.head.sha}:${rel}`) : null;
            if (buf === null) {
              beforeContent = null;
              beforeSource = "absent";
              beforeType = "file";
            } else {
              beforeContent = await this.store.putBlob(buf);
              beforeSource = "headBefore";
              beforeType = tree?.type === "blob" && tree.mode === "120000" ? "symlink" : "file";
              modeBefore = gitModeToFileMode(tree?.mode);
              binaryBefore = beforeType === "file" && isBinary(buf);
            }
          } else {
            beforeContent = null;
            beforeSource = "absent";
            beforeType = "file";
          }
        } else {
          const entry = indexMap.get(rel);
          if (entry) {
            const buf = await this.git.catFile(root, entry.sha);
            if (buf === null) {
              unavailablePaths.push(rel);
              continue;
            }
            beforeContent = await this.store.putBlob(buf);
            beforeSource = "index";
            beforeType = entry.mode === "120000" ? "symlink" : "file";
            modeBefore = gitModeToFileMode(entry.mode);
            binaryBefore = beforeType === "file" && isBinary(buf);
          } else {
            beforeContent = null;
            beforeSource = "absent";
            beforeType = "file";
          }
        }
        const afterContent = cur.content;
        const same = (beforeContent?.sha256 ?? null) === (afterContent?.sha256 ?? null);
        if (same && beforeType === cur.type && (beforeType === "symlink" || modeBefore === undefined || modeBefore === cur.mode)) continue;
        files.push({
          path: rel,
          before: beforeContent,
          after: afterContent,
          beforeSource,
          beforeType,
          afterType: afterContent ? cur.type : beforeType,
          modeBefore,
          modeAfter: afterContent ? cur.mode : undefined,
          binary: binaryBefore || cur.binary,
        });
      }

      const range = b.head.sha && headAfter.sha ? `${b.head.sha}..${headAfter.sha}` : null;
      const ancestor = range ? await this.git.isAncestor(root, b.head.sha!, headAfter.sha!) : false;
      const commitsCreated = ancestor && range ? await this.git.revListCount(root, range) : 0;
      const mergesInRange = commitsCreated > 0 && range ? await this.git.mergeCommitsCount(root, range) : 0;
      const commitsPushed = commitsCreated > 0 && headAfter.sha ? (await this.git.revListNotRemotes(root, headAfter.sha)).length < commitsCreated : false;

      const indexAfterRaw = await this.git.indexRaw(root);
      const indexAfterFp = sha256(indexAfterRaw);
      const stagingChanged = indexAfterFp !== b.indexFp;
      const inProgressAfter = await this.git.inProgress(root);
      const stashChanged = (await this.git.stashSha(root)) !== b.stashSha;

      return {
        project: b.project.rel,
        headBefore: b.head,
        headAfter,
        headMoved,
        commitsCreated,
        commitsPushed,
        mergesInRange,
        stagingChanged,
        indexBefore: stagingChanged ? await this.store.putCompressed(b.indexRaw) : null,
        indexBeforeFp: b.indexFp,
        indexAfterFp,
        inProgressAfter,
        stashChanged,
        d0Paths: [...b.d0.keys()],
        files,
        unavailablePaths,
      };
    });

    const changed = projects.filter((p) => p.files.length > 0 || p.headMoved || p.commitsCreated > 0 || p.stagingChanged || p.stashChanged || p.inProgressAfter.length > 0 || p.unavailablePaths.length > 0);
    if (changed.length === 0) return null;
    return {
      id: `t-${input.seq}-${randomId()}`,
      seq: input.seq,
      sessionId: input.sessionId,
      prompt: input.prompt,
      userEntryId: input.userEntryId,
      beforeLeafId: input.beforeLeafId,
      finalLeafId: input.finalLeafId,
      startedAt: this.startedAt,
      settledAt: nowIso(),
      projects: changed,
    };
  }
}
