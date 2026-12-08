/**
 * 文案表：每种语言一列（zh / en）。`t("key", { 参数 })` 按 `{参数}` 插值。
 * 语言来源优先级：config.json（/workspace-history lang） > .pi/settings.json 的 language > 系统 LC_ALL/LANG > 默认 zh。
 */
export type Lang = "zh" | "en";

type Params = Record<string, string | number | undefined | null>;

const ZH = 0;
const EN = 1;

export const STRINGS = {
  // ---- ui.ts ----
  "undo.filesConv": ["文件 + 对话", "Files + conversation"],
  "undo.conv": ["仅对话", "Conversation only"],
  "undo.files": ["仅文件", "Files only"],
  "undo.filesConvGit": ["文件 + 对话 + 回退 git 状态", "Files + conversation + git state"],
  "undo.cancel": ["取消", "Cancel"],
  "undo.back": ["返回", "Back"],
  "viewer.help": ["↑↓/j k 滚动 • Space/b 翻页 • Esc 关闭  ({shown}/{total})", "↑↓/j k scroll • Space/b page • Esc close  ({shown}/{total})"],

  // ---- workspace.ts ----
  "scope.noProjects": [".repo/project.list 中没有可用的 git 项目", "No usable git projects in .repo/project.list"],
  "scope.notGit": ["当前目录不是 git 仓库（也没有 .repo/project.list）", "Not a git repository (and no .repo/project.list)"],
  "scope.unavailable": ["不可用：{reason}", "Unavailable: {reason}"],
  "scope.unknownReason": ["未知原因", "unknown reason"],
  "scope.repoKind": ["repo 工作区", "repo workspace"],
  "scope.gitKind": ["git 仓库", "git repository"],
  "scope.describe": ["{kind} {root}；作用域 {n} 个项目：{list}", "{kind} {root}; scope: {n} project(s): {list}"],

  // ---- capture.ts ----
  "capture.beforeFailed": ["前观察失败，本轮改动不会标记为可恢复：{msg}", "Pre-turn observation failed; this turn will not be marked as recoverable: {msg}"],
  "capture.overlap": ["检测到未结算的上一轮，已停止旧观察以避免串轮", "An unsettled previous run was cancelled to prevent cross-turn contamination"],

  // ---- restore.ts ----
  "conflict.deleted": ["文件已不存在", "File no longer exists"],
  "conflict.modified": ["当前内容与记录不一致（轮次之后被改动）", "Current content differs from the record (modified after the turn)"],
  "conflict.chain": ["连续轮次之间内容不一致，无法链式回退", "Content differs between consecutive turns; cannot chain the undo"],
  "conflict.typeMode": ["文件类型或权限在轮次之后已变化", "File type or permissions changed after the turn"],
  "conflict.unsafe": ["路径不安全、包含符号链接祖先或超出项目范围", "Unsafe path, symlink ancestor, or path outside the project"],
  "restore.blobCorrupt": ["历史 blob 校验失败，已停止恢复", "History blob failed verification; restore stopped"],
  "restore.legacyJournal": ["发现旧版恢复日志。为避免误写，未自动执行；请备份后清理或人工恢复", "Legacy restore journal found. It was not executed; back it up and recover manually"],
  "restore.compensated": ["恢复失败；已将仍与事务目标一致的已执行操作补偿回原状态，未登记 redo。请查看原始失败原因和 Journal。", "Restore failed; completed operations still matching the transaction target were compensated to their original state, and no redo was recorded. Inspect the original failure and journal."],
  "recover.pending": ["检测到未完成的恢复日志。为避免覆盖后续修改，未自动续做；请运行 /workspace-history recover", "An unfinished restore was found. It was not resumed automatically; run /workspace-history recover"],
  "safe.untrusted": ["未信任此项目，不执行 Git 或创建历史；信任项目后再 /reload。", "Untrusted project: no Git commands or history creation; trust the workspace and reload first."],
  "safe.scopeChanged": ["工作区权限范围已变更；请重新加载，不执行旧计划。", "Workspace scope changed; reload instead of applying the old plan."],
  "safe.restoreBusy": ["工作区恢复尚未结束；本轮不记录。", "A workspace restoration is still pending; this run will not be recorded."],
  "safe.lastWarning": ["上次警告：{msg}", "Last warning: {msg}"],
  "safe.unbound": ["未能在本轮新条目中唯一确认触发消息；未发布撤销记录。", "No unique trigger entry could be verified for this run; no undo record published."],
  "safe.treeMismatch": ["导航落点或轮界无法核实；未执行文件计划。", "Tree destination or completed turn could not be verified; no file plan applied."],
  "safe.configFailed": ["未能保存项目设置：{msg}", "Could not persist the workspace policy: {msg}"],
  "safe.policyBusy": ["恢复正在执行；请等它结束后再改开关。", "Restoration is active; change policy after it completes."],
  "safe.draining": ["旧任务尚在清理，保留租约直到 I/O 结束，不启动重叠采集。", "Previous work is still draining; keep its lease until I/O completes and do not start overlapping capture."],
  "safe.owner": ["对话撤销需要可信配置 treeRestore: true、单一恢复插件及正确的轮末；未执行。", "Conversation undo needs trusted treeRestore: true, a single restore owner, and the exact turn boundary; not executed."],
  "safe.gitDisabled": ["Git 回退需要显式启用、可验证的对话轮界和交互确认；未执行。", "Git rollback needs explicit opt-in, a verified conversation boundary, and interactive confirmation; not executed."],
  "safe.navCancelled": ["导航取消或实际落点不符；未执行文件恢复。", "Navigation cancelled or actual leaf did not match; no file restoration executed."],
  "safe.partial": ["对话已移动，但文件/Git 阶段或记账未全部完成；请核查状态和日志，不要盲目重试。", "Conversation moved, but files/Git or bookkeeping did not complete; inspect state and journals before retrying."],
  "safe.redoOrigin": ["当前分支不是此次 redo 的起点；未执行。", "The current branch is not the origin of this redo; not executed."],
  "safe.flags": ["无效或互斥的 /undo 参数；未执行。", "Invalid or conflicting /undo arguments; not executed."],
  "safe.legacyMode": ["当前显式使用 legacy 兼容行为；安全默认是 observer，经过摘要审查的文件写入请使用 restore。", "Legacy behavior is explicitly enabled. Observer is the safe default; use restore for digest-reviewed file writes."],
  "safe.observer": ["observer 模式只允许记录、diff 和 dry-run；未执行恢复、对话导航、Git 或 recover 写入。", "Observer mode permits capture, diff and dry-run only; no restore, conversation navigation, Git or recover write was executed."],
  "safe.applyRequired": ["restore 模式先运行 --dry-run，再用 --files-only --apply=<计划摘要> 明确执行；本批不支持对话或 Git 组合恢复。", "In restore mode, run --dry-run first, then apply files only with --files-only --apply=<plan digest>; conversation and Git compound restores are not supported in this batch."],
  "safe.planChanged": ["计划摘要与当前恢复计划不一致；请重新 dry-run，未执行写入。", "The apply digest does not match the current plan; run dry-run again. Nothing was written."],
  "safe.previewFilesOnly": ["当前 dry-run 只支持仅文件恢复或重做。", "Dry-run currently supports files-only undo and redo."],
  "safe.scope": ["树文件联动：{tree}；根文件白名单：{files}", "Tree file restore: {tree}; root-file allowlist: {files}"],
  "recover.done": ["中断的恢复已安全续做：{summary}", "Interrupted restore completed safely: {summary}"],
  "recover.failed": ["恢复未执行或仅部分执行：{msg}", "Restore was not executed or only partially completed: {msg}"],
  "recover.none": ["没有待恢复的 journal", "No restore journal is pending"],
  "conflicts.more": ["… 还有 {n} 个", "… {n} more"],
  "conflicts.header": ["有 {n} 个文件与记录不一致，未做任何修改：\n{lines}", "{n} file(s) differ from the record; nothing was modified:\n{lines}"],
  "summary.restored": ["{n} 个文件恢复", "{n} restored"],
  "summary.created": ["{n} 个新建", "{n} created"],
  "summary.deleted": ["{n} 个删除", "{n} deleted"],
  "changes.modified": ["{n} 修改", "{n} modified"],
  "changes.added": ["{n} 新建", "{n} added"],
  "changes.deleted": ["{n} 删除", "{n} deleted"],
  "changes.none": ["无文件变化", "No file changes"],

  // ---- diff.ts ----
  "diff.status.added": ["新增", "added"],
  "diff.status.deleted": ["删除", "deleted"],
  "diff.status.modified": ["修改", "modified"],
  "diff.status.binary": ["二进制", "binary"],
  "diff.symlink": ["软链接：{path}", "Symlink: {path}"],
  "diff.linkBefore": ["--- 目标：{target}", "--- target: {target}"],
  "diff.linkAfter": ["+++ 目标：{target}", "+++ target: {target}"],
  "diff.absent": ["(不存在)", "(absent)"],
  "diff.failed": ["无法生成差异：{msg}", "Could not generate diff: {msg}"],
  "diff.truncated": ["… 已截断，共 {n} 行", "… truncated, {n} lines in total"],

  // ---- git-actions.ts ----
  "git.skip": ["跳过", "skipped"],
  "git.noCommitToEnd": ["轮次开始或结束时没有提交，无法 reset --soft", "No commit at the start or end of the turn; cannot reset --soft"],
  "git.warnPushed": ["本轮提交可能已推送到远端", "This turn's commits may already be pushed to a remote"],
  "git.warnDetached": ["当前是 detached HEAD，撤销后提交只存在于 reflog", "HEAD is detached; after the undo the commit will only exist in the reflog"],
  "git.undoCommitDesc": ["撤销本轮创建的 {n} 个提交（只移动分支指针，文件和暂存区不变）", "Undo the {n} commit(s) created this turn (moves the branch pointer only; files and index untouched)"],
  "git.headMovedSince": ["当前 HEAD 已不是本轮结束时的提交或分支（现为 {sha}），拒绝撤销", "HEAD is no longer the commit or branch from the end of this turn (now {sha}); refusing to undo"],
  "git.branchMoved": ["原分支的 tip 已变化，拒绝强制 checkout", "The original branch tip changed; refusing forced checkout"],
  "git.notAncestor": ["轮前提交不是当前提交的祖先，拒绝撤销", "The pre-turn commit is not an ancestor of the current commit; refusing to undo"],
  "git.hasMerge": ["区间内含 merge 提交，不自动撤销", "The range contains merge commits; not undoing automatically"],
  "git.commitUndone": ["已撤销 {n} 个提交", "Undid {n} commit(s)"],
  "git.resetSoftFailed": ["reset --soft 失败：{msg}", "reset --soft failed: {msg}"],
  "git.headNotMoved": ["本轮 HEAD 未变化", "HEAD did not change this turn"],
  "git.unborn": ["轮次开始时没有提交（unborn 分支），无处可切", "No commit at the start of the turn (unborn branch); nothing to switch back to"],
  "git.commitGone": ["轮前的提交已不存在（分支被删且已 GC），拒绝切回", "The pre-turn commit no longer exists (branch deleted and GC'd); refusing to switch back"],
  "git.warnBranchGone": ["原分支已不存在，将以 detached 方式切回轮前的提交", "The original branch no longer exists; will switch back to the pre-turn commit in detached mode"],
  "git.outsideChanges": ["工作区有 {n} 个不属于本轮的改动（如 {list}），切回分支会覆盖它们；请先 git stash 后重试", "The worktree has {n} change(s) not from this turn (e.g. {list}); switching branches would overwrite them. Run git stash first"],
  "git.checkoutDesc": ["切回轮次前的 HEAD（{ref}）", "Switch back to the pre-turn HEAD ({ref})"],
  "git.checkoutFailed": ["checkout 失败：{msg}", "checkout failed: {msg}"],
  "git.switchedTo": ["已切回 {ref}", "Switched back to {ref}"],
  "git.switchedDetached": ["已切回 {sha}（detached：原分支已不存在）", "Switched back to {sha} (detached: the original branch no longer exists)"],
  "git.headMismatch": ["checkout 后 HEAD 为 {sha}，与预期不符", "HEAD after checkout is {sha}, which is not what was expected"],
  "git.stagingUnchanged": ["本轮暂存区未变化", "The index did not change this turn"],
  "git.indexChangedSince": ["轮次之后暂存区又被改动（你自己 git add 过？），拒绝覆盖", "The index was changed after the turn (your own git add?); refusing to overwrite it"],
  "git.removals": ["，删除 {n} 条多余条目", ", removing {n} extra entries"],
  "git.restoreIndexCmd": ["git update-index -z --index-info  ({n} 条快照条目{removals})", "git update-index -z --index-info  ({n} snapshot entries{removals})"],
  "git.restoreIndexDesc": ["把暂存区恢复到轮次开始时的状态", "Restore the index to its state at the start of the turn"],
  "git.updateIndexFailed": ["update-index 失败：{msg}", "update-index failed: {msg}"],
  "git.indexRestored": ["暂存区已恢复", "Index restored"],
  "git.indexMismatch": ["恢复后暂存区与快照不一致", "The index does not match the snapshot after the restore"],
  "git.none": ["无", "none"],
  "git.listSeparator": ["、", ", "],

  // ---- controller.ts ----
  "action.reset-soft": ["撤销提交", "Undo commit"],
  "action.checkout": ["切回原分支", "Switch back to branch"],
  "action.restore-index": ["恢复暂存区", "Restore index"],
  "turn.unavailable": ["⚠ {n} 个文件的轮前内容不可得，撤销时会跳过", "⚠ pre-turn content of {n} file(s) is unavailable and will be skipped on undo"],
  "turn.head": ["HEAD：{a} → {b}", "HEAD: {a} → {b}"],
  "turn.commits": ["新提交：{n}{pushed}", "New commits: {n}{pushed}"],
  "turn.pushed": ["（可能已推送）", " (may be pushed)"],
  "turn.staging": ["暂存区：有变化", "Index: changed"],
  "turn.stash": ["stash：有变化", "stash: changed"],
  "turn.inProgress": ["进行中：{list}", "In progress: {list}"],
  "init.recovered": ["检测到上次未完成的文件恢复，已续做：{summary}", "Found an unfinished file restore from last time; completed it: {summary}"],
  "init.skipped": ["以下项目不是可用的 git 工作树，已跳过：{list}", "These projects are not usable git worktrees and were skipped: {list}"],
  "init.failed": ["workspace-history-for-pi 初始化失败：{msg}", "workspace-history-for-pi failed to initialize: {msg}"],
  "settle.failed": ["记录本轮改动失败：{msg}", "Failed to record this turn: {msg}"],
  "tree.title": ["切换对话位置{note}", "Switch conversation position{note}"],
  "tree.titleNote": ["（涉及 {n} 轮 git 状态变化，/tree 不执行 git 动作）", " (involves {n} turn(s) with git state changes; /tree does not perform git actions)"],
  "tree.notFollowed": ["文件未跟随对话恢复：{conflicts}", "Files did not follow the conversation: {conflicts}"],
  "tree.conflictQuestion": ["文件无法同步恢复，继续切换对话？", "Files cannot be restored consistently; switch the conversation anyway?"],
  "tree.followed": ["文件已跟随对话恢复：{summary}", "Files followed the conversation: {summary}"],
  "tree.restoreFailed": ["恢复文件失败：{msg}", "Restoring files failed: {msg}"],
  "common.unavailable": ["workspace-history-for-pi 不可用：{reason}", "workspace-history-for-pi unavailable: {reason}"],
  "common.notInitialized": ["未初始化", "not initialized"],
  "common.disabled": ["已关闭（/workspace-history on 开启）", "Disabled (/workspace-history on to enable)"],
  "undo.nothing": ["没有可撤销的 agent 操作", "No agent operation to undo"],
  "undo.preview": ["文件恢复 dry-run：不写文件、不移动对话、不执行 Git。\n计划摘要：{digest}\n未跟踪文件覆盖策略：{untracked}\n实际执行前仍必须重新校验。\n{lines}", "File restore dry-run: no file writes, conversation navigation or Git actions.\nPlan digest: {digest}\nUntracked-file capture policy: {untracked}\nExecution must revalidate all preconditions.\n{lines}"],
  "undo.previewFailed": ["文件恢复 dry-run 失败；未修改工作区：{msg}", "File restore dry-run failed; the workspace was not modified: {msg}"],
  "undo.title": ["撤销第 {seq} 轮：{prompt}\n{desc}", "Undo turn {seq}: {prompt}\n{desc}"],
  "undo.rescue": ["已保存救援副本：{dir}（{n} 个文件）", "Rescue copy saved: {dir} ({n} file(s))"],
  "undo.skipIndex": ["跳过「恢复暂存区」：{msg}", "Skipped \"Restore index\": {msg}"],
  "undo.skipAction": ["跳过「{title}」：{msg}", "Skipped \"{title}\": {msg}"],
  "undo.confirm": ["{msg}\n将执行：{cmd}{warn}", "{msg}\nWill run: {cmd}{warn}"],
  "undo.confirmWarn": ["\n⚠ {warning}", "\n⚠ {warning}"],
  "undo.confirmAgain": ["再次确认", "Confirm again"],
  "undo.filesRestored": ["已恢复文件：{summary}", "Files restored: {summary}"],
  "undo.indexResult": ["恢复暂存区：{msg}", "Restore index: {msg}"],
  "undo.convFailed": ["对话回退失败或被取消：{msg}", "Conversation undo failed or was cancelled: {msg}"],
  "undo.gitFailed": ["Git 回退未完成，已停止后续文件、对话和 redo 提交；可能已有部分 Git 动作执行，请查看日志与救援副本", "Git rollback did not complete; subsequent files, conversation, and redo were stopped. Some Git actions may already have run; inspect the journal and rescue copy"],
  "undo.partialFiles": ["对话回退未完成；已完成的文件撤销登记为仅文件 redo，未登记完整模式", "Conversation rollback was not completed; completed file changes were recorded as files-only redo, not the full mode"],
  "undo.hintResetSoft": ["{where}git reset --soft {sha}   # 撤销本轮提交（不动文件）", "{where}git reset --soft {sha}   # undo this turn's commit (files untouched)"],
  "undo.hintCheckout": ["{where}git checkout {ref}   # 切回轮前 HEAD", "{where}git checkout {ref}   # switch back to the pre-turn HEAD"],
  "undo.hintReset": ["{where}git reset -q   # 暂存区回到 HEAD（不改工作区）", "{where}git reset -q   # reset the index to HEAD (worktree untouched)"],
  "undo.gitHints": ["本轮改动过 git 状态（{mode} 模式不处理），需要时可手动执行：\n  {hints}", "This turn changed git state (not handled in \"{mode}\" mode). Run manually if needed:\n  {hints}"],
  "redo.nothing": ["没有可重做的操作", "Nothing to redo"],
  "redo.turnMissing": ["找不到对应的轮次记录，已清除该重做项", "Turn record not found; redo item cleared"],
  "redo.conflicts": ["无法重做。{conflicts}", "Cannot redo. {conflicts}"],
  "redo.files": ["已重做文件：{summary}", "Files redone: {summary}"],
  "redo.convFailed": ["对话前移失败：{msg}", "Conversation redo failed: {msg}"],
  "diff.usage": ["用法：/diff [n] —— n 表示往前数第 n 个有文件变化的 agent 操作，默认 1", "Usage: /diff [n] — n is the n-th most recent agent operation with file changes, default 1"],
  "diff.none": ["当前分支上还没有带文件改动的 agent 操作。", "No agent operation with file changes on this branch yet."],
  "diff.only": ["当前分支只有 {n} 个带文件改动的操作。", "Only {n} operation(s) with file changes on this branch."],
  "diff.title": ["第 {seq} 轮：{prompt}", "Turn {seq}: {prompt}"],
  "status.unavailable": ["Workspace history：不可用（{reason}）", "Workspace history: unavailable ({reason})"],
  "status.enabled": ["Workspace history：已开启（本项目）", "Workspace history: enabled (this project)"],
  "status.disabledMsg": ["Workspace history：已关闭（本项目）——停止记录，/undo /redo 与 /tree 文件联动停用；/diff 仍可查看", "Workspace history: disabled (this project) — recording stopped; /undo, /redo and /tree file sync are off; /diff still works"],
  "status.usage": ["用法：/workspace-history on|off|lang zh|en|status", "Usage: /workspace-history on|off|lang zh|en|status"],
  "status.line1": ["Workspace history：{state}{gitActions}", "Workspace history: {state}{gitActions}"],
  "status.policy": ["模式：{mode}；未跟踪文件策略：{untracked}", "Mode: {mode}; untracked-file policy: {untracked}"],
  "status.on": ["开启", "enabled"],
  "status.off": ["关闭（本项目）", "disabled (this project)"],
  "status.gitActionsOff": ["，git 动作已禁用", ", git actions disabled"],
  "status.scope": ["作用域：{kind} {root}，{n} 个项目（{list}）", "Scope: {kind} {root}, {n} project(s) ({list})"],
  "status.scopeNone": ["作用域：无", "Scope: none"],
  "status.storage": ["存储：{dir}", "Storage: {dir}"],
  "status.quota": ["逻辑状态用量：{used} / {max}", "Logical state usage: {used} / {max}"],
  "status.branch": ["当前分支：{n} 轮已记录{last}", "Current branch: {n} turn(s) recorded{last}"],
  "status.last": ["，最近一轮有 {n} 个文件变化{git}", "; the latest has {n} file change(s){git}"],
  "status.lastGit": ["，含 git 状态变化", ", including git state changes"],
  "status.skipped": ["已跳过项目：{list}", "Skipped projects: {list}"],
  "status.language": ["语言：{lang}（/workspace-history lang zh|en 切换）", "Language: {lang} (switch with /workspace-history lang zh|en)"],
  "status.languageSet": ["Workspace history：语言已切换为{lang}", "Workspace history: language set to {lang}"],
  "status.langName.zh": ["中文", "Chinese"],
  "status.langName.en": ["English", "English"],
  "cmd.undo": ["撤销最近一轮 agent 的文件改动（可选同时回退对话与 git 状态）", "Undo the latest agent turn's file changes (optionally also the conversation and git state)"],
  "cmd.redo": ["重做上一次撤销", "Redo the last undo"],
  "cmd.diff": ["查看第 n 个（默认 1）agent 操作的文件差异", "Show file changes of the n-th (default 1) agent operation"],
  "cmd.workspaceHistory": ["本项目开关、语言与状态：on | off | lang zh|en | status", "Project-local toggle, language and status: on | off | lang zh|en | status"],
} as const;

export type StringKey = keyof typeof STRINGS;

let current: Lang = "zh";

export function getLang(): Lang {
  return current;
}

export function setLang(lang: Lang): void {
  current = lang === "en" ? "en" : "zh";
}

export function isLang(value: unknown): value is Lang {
  return value === "zh" || value === "en";
}

/** 按系统区域猜测：LC_ALL / LC_MESSAGES / LANG 以 zh 开头 → zh，否则 en；都没有 → zh（默认） */
export function detectLang(env: Record<string, string | undefined> = process.env): Lang {
  const locale = env.LC_ALL || env.LC_MESSAGES || env.LANG;
  if (!locale) return "zh";
  return /^zh\b|^zh_/i.test(locale) || locale.toLowerCase().startsWith("zh.") ? "zh" : "en";
}

export function t(key: StringKey, params: Params = {}): string {
  const entry = STRINGS[key];
  const template = entry[current === "en" ? EN : ZH];
  return template.replace(/\{(\w+)\}/g, (m, name: string) => {
    const v = params[name];
    return v === undefined || v === null ? m : String(v);
  });
}
