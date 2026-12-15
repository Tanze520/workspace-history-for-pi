/** 全部共享类型。所有 interface/type 都是可擦除语法，便于 Node 原生类型剥离。 */

export interface Ref {
  sha256: string;
  size: number;
}

/** null 表示文件不存在 */
export type Content = Ref | null;

/** Canonical names. The 0.2.0 names observer/restore/legacy remain accepted everywhere via canonicalMode(). */
export type OperationMode = "readonly" | "review" | "direct";
export type UntrackedFiles = "all" | "normal" | "no" | "agent";
export type UndoDefault = "ask" | "files" | "conversation" | "both";

export type BeforeSource = "snapshot" | "headBefore" | "index" | "absent";

export type ChangeOrigin = "tool-matched" | "mixed" | "unknown";

export interface FileChange {
  /** 相对项目根的 POSIX 路径 */
  path: string;
  before: Content;
  after: Content;
  beforeSource: BeforeSource;
  beforeType: "file" | "symlink";
  afterType: "file" | "symlink";
  modeBefore?: number;
  modeAfter?: number;
  binary: boolean;
  /** Legacy records only have tool; those have no continuity proof. */
  tool?: "edit" | "write";
  origin?: ChangeOrigin;
}

export function changeOrigin(file: FileChange): ChangeOrigin {
  if (file.origin === "mixed") return "mixed";
  return file.origin === "tool-matched" && (file.tool === "write" || file.tool === "edit") ? "tool-matched" : "unknown";
}

export interface HeadInfo {
  /** 分支名；detached 时为 "HEAD"；unborn 时为 "HEAD" */
  ref: string;
  sha: string | null;
}

export interface ProjectTurn {
  /** 相对 workspace 根的路径；纯 git 项目为 "." */
  project: string;
  headBefore: HeadInfo;
  headAfter: HeadInfo;
  headMoved: boolean;
  commitsCreated: number;
  /** 本轮实际创建的提交；旧版本记录没有该字段，不能用于自动 Git 回退 */
  createdCommitShas?: string[];
  /** 自动 reset 的安全目标；通常是目标分支自己的轮前 tip */
  resetTarget?: string | null;
  commitsPushed: boolean;
  mergesInRange: number;
  stagingChanged: boolean;
  /** 压缩后的 `git ls-files -s -z` 快照；仅在 stagingChanged 时存在 */
  indexBefore: Ref | null;
  indexBeforeFp: string;
  indexAfterFp: string;
  inProgressAfter: string[];
  stashChanged: boolean;
  /** 轮次开始时的脏文件路径（切回原分支的预检用） */
  d0Paths: string[];
  /** 轮前已脏但本轮未改的文件；checkout 后必须单独恢复，普通 undo 不把它们算作本轮变化 */
  preTurnDirtyFiles?: FileChange[];
  files: FileChange[];
  /** 本轮开始时的未跟踪文件覆盖策略；旧记录缺省表示策略未知 */
  untrackedFiles?: UntrackedFiles;
  unavailablePaths: string[];
}

export interface TurnRecord {
  id: string;
  seq: number;
  sessionId: string;
  prompt: string;
  userEntryId: string;
  beforeLeafId: string;
  finalLeafId: string;
  startedAt: string;
  settledAt: string;
  projects: ProjectTurn[];
  /** A partial record can restore only the known subset; it is never safe to skip over. */
  coverage?: "complete" | "partial";
  /** custom message 启动的 run 只允许文件恢复，不回退对话；旧记录缺省为 true */
  canUndoConversation?: boolean;
  /** 2 means that the trigger entry was bound after it was actually appended by pi. */
  anchorVersion?: 2;
}

export function projectTurnHasGitChanges(pt: ProjectTurn): boolean {
  return pt.headMoved || pt.commitsCreated > 0 || pt.stagingChanged;
}

export function turnHasChanges(t: TurnRecord): boolean {
  return t.projects.some((pt) => pt.files.length > 0 || projectTurnHasGitChanges(pt));
}

export interface Project {
  /** 绝对路径（realpath） */
  root: string;
  rel: string;
  /** 存储目录用的键 */
  key: string;
}

/** Non-empty project rels are Git repositories; the empty rel can only address allowlisted files. */
export const ROOT_FILES_REL = "";

export interface Scope {
  rootFiles?: string[];
  kind: "repo" | "git" | "none";
  workspaceRoot: string;
  projects: Project[];
  reason?: string;
  skipped: string[];
}

export interface Settings {
  enabled: boolean;
  mode: OperationMode;
  gitActions: boolean;
  /** Explicit operator assertion: no other extension restores files on tree navigation. */
  treeRestore: boolean;
  /** Missing on older configurations: inherit the old treeRestore opt-in. */
  conversationRestore?: boolean;
  fileRestore: boolean;
  undoDefault: UndoDefault;
  protectUserChanges: boolean;
  projects: string[];
  rootFiles: string[];
  maxFileBytes: number;
  maxTurnBytes: number;
  maxPathsPerTurn: number;
  turnTimeoutMs: number;
  maxGitOutputBytes: number;
  maxStoreBytes: number;
  /** 整个状态目录的逻辑内容配额；不代替物理剩余空间检查 */
  maxStateBytes: number;
  untrackedFiles: UntrackedFiles;
  gitTimeoutMs: number;
  retainSessions: number;
  maxConcurrency: number;
  log: boolean;
  /** 界面语言；未设置时按系统区域 */
  language?: import("./i18n.ts").Lang;
}

export interface Storage {
  stateDir: string;
  configPath: string;
  settings: Settings;
  /** false 表示工作区不是 git/repo 项目，功能不可用 */
  available: boolean;
}

export type UndoMode = "files+conv" | "conv" | "files" | "files+conv+git";

export interface RedoItem {
  turnId: string;
  mode: UndoMode;
  /** A selective files-only undo must replay exactly its original subset. */
  paths?: string[];
  /** Semantic precondition: last non-wsfp entry at undo time, null for root. */
  originLeaf?: string | null;
}

export interface PlanStep {
  turnId: string;
  seq: number;
  kind: "undo" | "redo";
  coverage?: TurnRecord["coverage"];
  project: Project;
  files: FileChange[];
}

export interface Conflict {
  project: string;
  path: string;
  reason: string;
}

export interface RestoreSummary {
  restored: number;
  created: number;
  deleted: number;
  modes: number;
  conflicts: Conflict[];
  unavailable: string[];
}

/** 恢复 journal 中的单个原子操作 */
export interface FileOp {
  project: string;
  path: string;
  /** 仅供当前进程使用；journal 恢复时必须根据 scope 重新计算，不能信任持久化绝对路径 */
  abs: string;
  write: Content;
  type: "file" | "symlink";
  mode?: number;
  /** 写入前必须匹配的状态；null 表示路径必须不存在 */
  expected?: { sha256: string | null; type: "file" | "symlink"; mode?: number } | null;
  /** v3 补偿恢复所需的轮前/当前内容引用；必须由 expected 再次校验 */
  rescue?: Content;
  rescueType?: "file" | "symlink";
  rescueMode?: number;
}

export interface RestoreJournal {
  txId?: string;
  /** v2 仅向前续做；v3 支持带精确状态检查的失败补偿 */
  version?: 2 | 3;
  phase?: "apply" | "compensating";
  /** File-only commands: identify the application state to finalize after a crash. */
  fileTurn?: { id: string; kind: "undo" | "redo" };
  ops: FileOp[];
  /** apply 为已完成前缀；compensating 为仍待补偿的前缀 */
  done: number;
}

export type GitActionKind = "reset-soft" | "checkout" | "restore-index";

export interface GitActionResult {
  kind: GitActionKind;
  status: "done" | "refused" | "failed" | "skipped";
  message: string;
  cmd?: string;
  /** 需要用户再次确认的警告（如“提交可能已推送”） */
  warning?: string;
}

export interface StatusEntry {
  x: string;
  y: string;
  path: string;
  origPath?: string;
  untracked: boolean;
  unmerged: boolean;
}

export interface IndexEntry {
  mode: string;
  sha: string;
  stage: number;
  path: string;
}
