/** Use erasable TypeScript declarations so Node can strip the types at runtime. */

export interface Ref {
  sha256: string;
  size: number;
}

/** A null reference means the path was absent, not that the file was empty. */
export type Content = Ref | null;

/** Canonical runtime modes. The configuration loader also accepts the legacy mode names. */
export type OperationMode = "readonly" | "review" | "direct";
export type UntrackedFiles = "all" | "normal" | "no" | "agent";
export type UndoDefault = "ask" | "files" | "conversation" | "both";

export type BeforeSource = "snapshot" | "headBefore" | "index" | "absent";

export type ChangeOrigin = "tool-matched" | "mixed" | "unknown";

export interface FileChange {
  /** POSIX path relative to the project root, or to the workspace root for loose files. */
  path: string;
  before: Content;
  after: Content;
  beforeSource: BeforeSource;
  beforeType: "file" | "symlink";
  afterType: "file" | "symlink";
  modeBefore?: number;
  modeAfter?: number;
  binary: boolean;
  /** Older records can name a tool without proving that its writes were continuous. */
  tool?: "edit" | "write";
  origin?: ChangeOrigin;
  /** Session attribution is independent of tool-result verification. */
  attribution?: "self" | "shared" | "unverified";
  /** Version 2 verifies the expected bytes of every write and edit in the chain. */
  proofVersion?: 2;
  /** The preimage differs from the selected conversation branch after navigation. */
  divergentBase?: true;
}

export function changeOrigin(file: FileChange): ChangeOrigin {
  if (file.origin === "mixed") return "mixed";
  if (file.origin !== "tool-matched") return "unknown";
  // Unversioned write matches already checked the requested hash; edits did not.
  if (file.tool === "write" && file.proofVersion === undefined) return "tool-matched";
  return file.proofVersion === 2 && (file.tool === "write" || file.tool === "edit") ? "tool-matched" : "unknown";
}

export interface HeadInfo {
  /** Branch name, or "HEAD" for a detached or unborn HEAD. An unborn HEAD has a null SHA. */
  ref: string;
  sha: string | null;
}

export interface ProjectTurn {
  /** Workspace-relative project path, "." for the workspace Git root or "" for allowlisted loose files. */
  project: string;
  headBefore: HeadInfo;
  headAfter: HeadInfo;
  headMoved: boolean;
  commitsCreated: number;
  /**
   * Commits reachable from the final tip but not from the initial HEAD or local branches.
   * This is a reachability difference, not proof that the agent authored those commits.
   */
  createdCommitShas?: string[];
  /** Candidate reset target derived from the initial branch tips. The Git plan must validate it again. */
  resetTarget?: string | null;
  commitsPushed: boolean;
  mergesInRange: number;
  stagingChanged: boolean;
  /** Compressed pre-turn ls-files -s -z output, stored only when the index fingerprint changes. */
  indexBefore: Ref | null;
  indexBeforeFp: string;
  indexAfterFp: string;
  inProgressAfter: string[];
  stashChanged: boolean;
  /** Paths with explicit before-images, including dirty files and paths needing raw byte snapshots. */
  d0Paths: string[];
  /** Unchanged paths with before-images. Protect them during Git rollback, not ordinary file undo. */
  preTurnDirtyFiles?: FileChange[];
  files: FileChange[];
  /** Capture policy for this Git project. Missing for loose files and older records with unknown coverage. */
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
  /** Start cursor for later peer-write checks. Missing on pre-ledger records. */
  activity?: { epoch: string; seq: number };
  /** Dropped external preimages are not file restore targets. */
  excluded?: number;
  /** Missing on older records or when the host did not report a settlement. */
  aborted?: boolean;
  /** A partial record can restore only the known subset; it is never safe to skip over. */
  coverage?: "complete" | "partial";
  /** Conversation undo requires a verified user trigger and turn boundary; custom triggers are file-only. */
  canUndoConversation?: boolean;
  /** Version 2 binds the trigger after Pi appends it to the session tree. */
  anchorVersion?: 2;
}

export function projectTurnHasGitChanges(pt: ProjectTurn): boolean {
  return pt.headMoved || pt.commitsCreated > 0 || pt.stagingChanged;
}

export function turnHasChanges(t: TurnRecord): boolean {
  return t.projects.some((pt) => pt.files.length > 0 || projectTurnHasGitChanges(pt));
}

export interface Project {
  /** Canonical absolute path to the worktree or the loose-file root. */
  root: string;
  rel: string;
  /** Filesystem-safe identifier derived from the workspace-relative project path. */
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
  /** When unset, inherit treeRestore for compatibility with older configurations. */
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
  /** Logical quota for the entire state directory, independent of available disk space. */
  maxStateBytes: number;
  untrackedFiles: UntrackedFiles;
  gitTimeoutMs: number;
  retainSessions: number;
  maxConcurrency: number;
  log: boolean;
  /** Workspace language preference. A local override takes priority, then the system locale is the fallback. */
  language?: import("./i18n.ts").Lang;
}

export interface Storage {
  stateDir: string;
  configPath: string;
  settings: Settings;
  /** Storage availability is separate from Git or repo support, which is determined by Scope.kind. */
  available: boolean;
}

export type UndoMode = "files+conv" | "conv" | "files" | "files+conv+git";

export interface RedoItem {
  turnId: string;
  mode: UndoMode;
  /** A selective files-only undo must replay exactly its original subset. */
  paths?: string[];
  /** Expected conversation leaf after undo, ignoring workspace history markers. Null denotes the root. */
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

/** One path operation in the restore journal. The transaction as a whole is not atomic. */
export interface FileOp {
  project: string;
  path: string;
  /** Never trust a serialized absolute path. Resolve the project and relative path against the current scope. */
  abs: string;
  write: Content;
  type: "file" | "symlink";
  mode?: number;
  /** Required state before a write. Null requires the path to be absent. */
  expected?: { sha256: string | null; type: "file" | "symlink"; mode?: number } | null;
  /** Content for v3 compensation. Its fingerprint, type and mode must match the expected state. */
  rescue?: Content;
  rescueType?: "file" | "symlink";
  rescueMode?: number;
}

export interface RestoreJournal {
  txId?: string;
  /** Version 2 resumes forward only. Version 3 can also compensate verified writes in reverse. */
  version?: 2 | 3;
  phase?: "apply" | "compensating";
  /** One staged no-clobber creation. Its direction survives a switch to compensation. */
  pendingLink?: {
    txId: string;
    index: number;
    phase: "apply" | "compensating";
    tmp: string;
    dev: string;
    ino: string;
    sha256: string;
    type: "file" | "symlink";
    mode: number;
  };
  /** File-only commands: identify the application state to finalize after a crash. */
  fileTurn?: { id: string; kind: "undo" | "redo" };
  ops: FileOp[];
  /**
   * Length of the recorded prefix. It grows on apply and shrinks on compensation.
   * Recovery also checks the next operation in case its write preceded the progress update.
   */
  done: number;
}

export type GitActionKind = "reset-soft" | "checkout" | "restore-index";

export interface GitActionResult {
  kind: GitActionKind;
  status: "done" | "refused" | "failed" | "skipped";
  message: string;
  cmd?: string;
  /** Optional warning text. Git plans with warnings require a second confirmation. */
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
