# workspace-history-for-pi

**English** | [中文](README.zh.md)

Inspect, undo and redo file changes by conversation turn in Pi. Works in plain Git repositories and Android `repo` workspaces with multiple projects.

- **Inspect before restoring.** Use [`/diff`](#diff) to see the patch and a dry run to check whether the files on disk still match the plan.
- **Choose what to undo.** Select one file, one project or tool-matched files, or move files and the conversation back together.
- **Keep Git independent.** Ordinary file restores leave branches, commits and the index alone. Git rollback is off by default.

> [!IMPORTANT]
> The default `readonly` mode records history but blocks restores. It is not an agent sandbox. A failed activity registration can block a `write` or `edit` call; the extension does not intercept shell writes or external editors. Snapshots do not replace backups.

## Contents

- Get started: [1. Installation](#1-installation) · [2. Quick start](#2-quick-start) · [3. Core concepts](#3-core-concepts) · [4. Modes](#4-modes)
- Reference: [5. Commands](#5-commands) · [6. Configuration](#6-configuration) · [7. Git and Android repo](#7-git-and-android-repo) · [8. Capture and safeguards](#8-capture-and-safeguards)
- Maintenance: [9. Storage and performance](#9-storage-and-performance) · [10. Recovery and troubleshooting](#10-recovery-and-troubleshooting) · [11. FAQ](#11-faq) · [12. Development and testing](#12-development-and-testing)
- Related: [Changelog](CHANGELOG.md) · [Migration notes](CHANGELOG.md#migration-notes) · [Isolated worktree proposal](docs/worktree-backend.md)

## 1. Installation

Requires Pi, Git and Node.js ≥ 22.19. The declared Pi SDK peer range is `>=1.2.0`; the [release check](#12-development-and-testing) targets 1.8.x, not every version in that range. Use a local filesystem with SQLite file locking. Restores also require hard links.

### Install from GitHub or a local checkout

Review the extension code first, then choose one of these terminal commands.

```sh
pi install git:github.com/Tanze520/workspace-history-for-pi
```

For a local checkout, point Pi at the directory containing `package.json`:

```sh
pi install /absolute/path/to/workspace-history-for-pi
```

### Try it without installing

Run these POSIX commands in a disposable Git repository. They give this Pi process a temporary configuration directory, disable extension discovery and explicitly load this extension. Workspace history still lives inside the trial repository.

```sh
(
  set -e
  cd /path/to/disposable-workspace
  trial_agent_dir=$(mktemp -d)
  PI_CODING_AGENT_DIR="$trial_agent_dir" pi --no-extensions -e /absolute/path/to/workspace-history-for-pi/extensions/index.ts
)
```

### Verify the installation

Start Pi in the target workspace or run `/reload` in an existing session. Trust only projects you have reviewed. Run `/workspace-history status` to check the mode and repositories in scope. Without project trust the extension runs no Git and creates no history. Run `/reload` after granting trust.

> [!WARNING]
> Disable other restore extensions such as `pi-undo-redo`. Even extensions with different command names can both react to conversation navigation.

## 2. Quick start

After installing, try this in a temporary Git repository with a configured Pi model. These commands create and commit a tracked test file without modifying your current project:

```sh
(
  set -e
  demo_dir=$(mktemp -d)
  cd "$demo_dir"
  git init -q
  echo 'port=8080' > server.conf
  git add server.conf
  git -c user.name=Demo -c user.email=demo@example.invalid commit -qm "Initial port"
  pi
)
```

Trust this test repository in the new interactive Pi session, then proceed in order:

| Step | Input | Expected result |
| --- | --- | --- |
| 1 | `/workspace-history status` | Recording is on and the trial repository is in scope |
| 2 | `/workspace-history settings` | Set **Session mode** to `direct`, confirm, then leave settings |
| 3 | Change only the port in `server.conf` from 8080 to 9090. Do not commit. | Wait for the agent to finish the turn |
| 4 | `/diff` | See `8080 → 9090` |
| 5 | `/undo --files-only --dry-run` | Preview one replacement without writing |
| 6 | `/undo --files-only` | Port returns to `8080`; the conversation stays put |
| 7 | `/diff --redo`, then `/redo` | See the replay direction, then restore `9090` |

Do not send a new prompt or switch conversation branches between steps 6 and 7: either invalidates redo. For explicit approval before every file restore, use the [two-step review procedure](#undo).

## 3. Core concepts

A turn starts with your prompt and ends when the agent finishes or stops. The extension compares snapshots before and after the turn. Individual tool calls are not separate undo steps.

```text
Prompt → Before snapshot → Agent tools → After snapshot → Turn history
                                                         ├─ /diff  inspect
                                                         ├─ /undo  undo → /redo replay
                                                         └─ /tree  navigate (optional file sync)
```

The extension does not inject snapshots into model requests, change the system prompt or register model tools. History may include manual saves or writes by other processes. Evidence classifies files as **tool-matched, mixed or unknown**; see [capture and safeguards](#8-capture-and-safeguards).

### Files, conversation and Git are independent

Suppose a turn changes the port from `8080` to `9090` and advances from commit A to B. Each row starts at B and assumes a successful undo:

| Undo scope | Port on disk | Conversation position | Git HEAD |
| --- | ---: | --- | --- |
| Files only | 8080 | End of turn | B |
| Conversation only | 9090 | Before the prompt | B |
| Files + conversation | 8080 | Before the prompt | B |
| Files + conversation + Git (same-branch commit rollback) | 8080 | Before the prompt | A |

After ordinary file undo, `git status` may show uncommitted changes because HEAD and the index did not move. Conversation undo moves the current position without deleting history. Clients with an input box get the original prompt back without sending it.

## 4. Modes

The mode grants permissions, command flags select the scope, and preflight checks determine whether a write can proceed. This table assumes a trusted project with recording enabled.

| Command | `readonly` (default) | `review` | `direct` |
| --- | --- | --- | --- |
| [`/undo`](#undo) | Refused | Files only; preview and approve with a digest | TUI menu by default, or specify the scope |
| [`/redo`](#redo) | Refused | Files only; needs a new preview and digest | Replay what was actually undone |
| [`/diff`](#diff) | Inspect history | Inspect history | Inspect history |
| [`/tree`](#tree) | Conversation only | Conversation only | Navigation only by default; optional file sync |
| `/undo --dry-run`, `/redo --dry-run` | Check files only | Check files and get the required digest | Optional check; no digest needed to execute |
| `/undo --git` | Refused | Refused | Requires extra permissions and interactive confirmation |
| [`/workspace-history recover`](#workspace-history-recover) | Cannot resume | Follow the existing journal | Follow the existing journal |

Previews never navigate or roll back Git. `/redo --dry-run` works **only when the next redo item is files-only**. `fileRestore: false` blocks file writes, Git rollback, tree sync and `recover`.

### readonly: record and inspect

Use this to observe changes first. You can inspect diffs, check conflicts and generate a plan, but a digest does not grant write access. Unlike disabling recording, this still captures future turns.

### review: approve each file restore

For important projects or shared worktrees, inspect the plan, then approve it with the same scope and digest. Checks run again before writing. Conversation undo, `/tree` file sync and Git rollback are unavailable regardless of other switches. Journal v3 supports compensation after a write failure.

### direct: choose the restore scope

For frequent undo and redo, skip the digest step. Permissions, current files and history integrity are still checked, and some operations require confirmation. Conversation undo, tree sync and Git rollback require additional settings. Journal v2 file transactions can only resume forward.

### Switching modes

In `/workspace-history settings`, **Session mode** applies only to the current session, in memory. Select `default` to inherit the workspace default. Exit, `/new`, a session switch, `/resume` or `/reload` resets the choice. Resuming retained history does not restore an old temporary grant.

**Workspace default** applies to new and inheriting sessions. Precedence: `config.json` → `.pi/settings.json` → `readonly`. Here `default` clears the persistent local override. Legacy names `observer`, `restore` and `legacy` map to `readonly`, `review` and `direct`.

- Example: keep `review` as the workspace default, choose `direct` in terminal A and `readonly` in B. Neither temporary choice overwrites the other. New sessions still inherit `review`. The default is not a permission ceiling. Recording, project trust and restore permissions remain independent checks.
- TUI and RPC require confirmation for `direct`, including by inheritance when clearing an override. Inheriting sessions recheck an external change on new turns, status, navigation and restore. They switch to read-only or pause writes rather than silently gain permissions. Even if the default cycles back, reselect session mode or run `/reload` to resume paused writes.
- Temporary mode changes use a session-local mutex. Switching away and back invalidates the pending approval; preview again. Undo, redo and Git dialogs do not hold the workspace restore lock while waiting for input. The extension locks and rechecks the plan before executing.

## 5. Commands

**Jump to:** [`/diff`](#diff) · [`/undo`](#undo) · [`/redo`](#redo) · [`/tree`](#tree) · [Settings](#workspace-history-settings) · [Status](#workspace-history-status) · [Check](#workspace-history-check) · [Recovery](#workspace-history-recover)

`/undo`, `/redo` and `/diff` are standalone commands. There is no long form such as `/workspace-history undo`. Pi provides `/tree`. Enter the examples below in Pi, not in a shell.

### `/diff`

**Compare the snapshots saved for a turn, not `git diff`.** `/diff n` counts backwards on the current conversation branch, counting only turns with file changes and skipping pure Q&A. Existing history remains readable when recording is off.

Suppose T1 changed the port in a tracked `server.conf` from `8080` to `9090`, then T2 changed it to `9999`. A files-only undo of T2 leaves the conversation at T2 but puts the port back to `9090`:

| Command | Before undo | After undoing only T2's files |
| --- | --- | --- |
| `/diff` or `/diff 1` | T2: `9090 → 9999` | Still T2: `9090 → 9999` |
| `/diff 2` | T1: `8080 → 9090` | Still T1: `8080 → 9090` |
| `/diff --undo` | Next files-only undo: `9999 → 9090` | Next files-only undo: `9090 → 8080` |
| `/diff --redo` | No files to replay | Replay T2: `9090 → 9999` |

`/diff --undo` excludes paths already undone. `/diff --redo` shows only files in the next redo item; a conversation-only redo has no file diff. In a client with a UI, select a file to see its patch. In the terminal, ↑↓ or `j/k` scroll, `Space/b` page, `g/G` jump to the start/end, and `q`, `Esc` or `Enter` close the viewer.

> [!TIP]
> **A diff does not guarantee a restore.** If you manually change `9999` to `7777` after T2, the diff still works but a preview detects the conflict. Use `/undo --files-only --dry-run` to check the worktree and history and list each create, replace or delete with its before/after state.

### `/undo`

**Choose the scope directly (direct).** Explicit flags take precedence over `undoDefault`. An unavailable operation is refused, not replaced by a different undo.

| Command | Effect | Matching `undoDefault` |
| --- | --- | --- |
| `/undo` | Interactive terminal (TUI): menu of available actions, diff or cancel. Other clients default to files only | `ask` (default) |
| `/undo --files-only` | Restore files without moving the conversation | `files` |
| `/undo --conv-only` | Move the conversation back without writing files | `conversation` |
| `/undo --with-conversation` | Restore files and conversation without Git rollback | `both` |
| `/undo --git` | Files + conversation + separately confirmed [Git rollback](#git-rollback) | Cannot be the default |

- Conversation undo requires effective `conversationRestore` permission, a conversation positioned at the end of the target turn and no known competing restore extension. Turns triggered by extension API custom messages cannot undo the conversation.
- Suppose T1 changed files and T2 was a question or was interrupted with Esc. If Pi recorded T2 and capture verified no file changes, `/undo --conv-only` backs out of T2 only. With conversation undo enabled, the default TUI `ask` menu offers only conversation undo and cancel. If a tool wrote files before interruption, the extension still settles T2 and uses the recorded changes.
- **Undoing files from an earlier turn needs separate approval.** If the conversation is at T2 but the file target is T1 (including after a files-only undo of T2), check both turn numbers. Cancel is first. Viewing the diff writes nothing. Only “Confirm undo of files from turn 1” followed by successful safety checks can restore those files. The conversation stays at T2.
- Neither `undoDefault: "files"`, `--files-only`, file filters nor a `review` digest replaces this approval. Non-interactive clients cannot write across turns. Use `/diff --undo` or `/undo --files-only --dry-run` to inspect the target. Cross-turn digests are bound to the current conversation tip; preview again after changing turns.
- A partially undone or incompletely captured turn cannot undo files and conversation together. `direct` rejects `--apply`.
- **Concurrent terminals:** A writes only `a.c`. B finishes editing `b.c` during A’s turn. Ordinary file undo in A excludes identified peer changes even after B finishes. Redo replays only the actual undo subset. Changes observed during pure Q&A or known read-only tools are not file targets for that session, nor are they treated as an empty turn to skip.

**Inspect and approve (review).** Enter the two commands separately. Read the plan, then replace `<digest>` (including the brackets) with all 64 hexadecimal characters from this preview:

```text
/undo --files-only --dry-run
/undo --files-only --apply=<digest>
```

Applying requires both `--files-only` and `--apply`. A changed plan, wrong digest or file conflict blocks the write. Check the workspace and preview again instead of reusing an old digest.

**Selective undo.** These commands are for `direct`. In `review`, append `--dry-run` first and keep the same selection when applying.

| Scope | Command |
| --- | --- |
| One file | `/undo --files-only --path=frameworks/base/main.c` |
| One project in an Android `repo` workspace | `/undo --files-only --project=frameworks/base` |
| Only tool-matched files | `/undo --files-only --safe-only` |

For example, in `review` undo only `frameworks/base`, leaving changes to `system/core` from the same turn alone:

```text
/undo --files-only --project=frameworks/base --dry-run
/undo --files-only --project=frameworks/base --apply=<digest>
```

Paths are relative to the workspace root and cannot contain whitespace. Choose either `--path` or `--project`; either can be combined with `--safe-only`. Selection filters only the remaining files of the target turn. No match stops the undo rather than searching older turns. `--safe-only` selects whole files, not individual edits within a mixed file.

### `/redo`

Redo runs in reverse undo order and replays only what was undone: files, conversation or both. It does not call the model again, rerun tools or replay Git actions.

- `readonly` refuses execution. You can preview if the next item is files-only.
- In `review`, run `/redo --files-only --dry-run`, inspect the plan, then run `/redo --files-only --apply=<new-digest>`. The undo digest cannot be reused.
- In `direct`, run `/redo`. It ignores `undoDefault`. If you specify an operation type, it must match the undo record, e.g. `/redo --conv-only` cannot follow a files-only undo.

Redo automatically uses the original subset. **Do not** repeat `--path`, `--project` or `--safe-only`. After undoing only `frameworks/base`, redo will not touch `system/core`.

A new prompt, successful independent conversation navigation, completed `recover` or a Git rollback that switches branches clears pending redo entries. Diffs and previews do not. Moving the conversation alone does not mark undone files as reapplied. Resuming a session uses the latest file operation, not the position of an old conversation node.

### `/tree`

Pi's session tree jumps to a chosen node; it is not a series of `/undo` calls. In `readonly` and `review`, Pi navigates without this extension syncing files. In `direct`, separate switches control **whether commands can move the conversation** and **whether navigation can change files**.

| `conversationRestore` | `treeRestore` | `/undo` and `/redo` can move the conversation | `/tree` can sync files |
| --- | --- | --- | --- |
| `false` | `false` | No | No |
| `true` | `false` | Yes | No |
| `false` | `true` | No | Yes |
| `true` | `true` | Yes | Yes |

The table assumes `direct`, `fileRestore: true` and no competing restore extension. `treeRestore` defaults to off. **Omitting** `conversationRestore` makes it inherit `treeRestore`; an explicit `false` does not. `/tree` never performs Git rollback or switches Git branches.

In the port example, start at T2 **before undoing it**, with the port still at `9999`. Select the **end of T1** in `/tree`. Without sync, the conversation moves to T1 and the port stays at `9999`. With sync enabled and a verifiable file plan, the interactive terminal offers these choices:

| Choice | Conversation position | Port in the file |
| --- | --- | --- |
| Files + conversation (checks and restore succeed) | T1 | `9090` |
| Conversation only | T1 | `9999` |
| Cancel | T2 | `9999` |

When navigating across conversation branches, for example from T3 to T5, file sync follows this order:

```text
T1 ─┬─ T2 ─ T3    current branch
    └─ T4 ─ T5    target branch

Undo T3 → Undo T2 → Apply T4 → Apply T5
```

- A history gap, a turn with separately undone files or a target within a tool sequence can block sync. On file conflicts the terminal offers conversation only or cancel.
- RPC and print have no such menu. If navigation occurs with sync enabled, files follow automatically after authorization and checks. Conflicts skip file restore with a warning.
- Cancelled navigation writes no files. If file restore fails after navigation, the extension reports it; the conversation and worktree may temporarily disagree.

**Navigation is not checkout.** If T1 edits `a.c` and T2 edits `b.c`, moving only the conversation back to T1 leaves `b.c` as edited. Ordinary navigation marks affected paths without an extra dialog. Before restore, the extension checks those paths. A mismatch elsewhere requires an interactive, files-only confirmation; it cannot trigger a combined conversation or Git restore. Target conflicts, unknown paths and capture gaps still block writes.

A new turn on an older branch starts from the actual disk contents. If the known starting point differs from the conversation branch, the diff and preview warn you. Undo restores the actual preimage, not necessarily the parent conversation state.

### `/workspace-history settings`

In the TUI, use `Tab` to switch pages, ↑↓ to select, `Enter` to edit and `Esc` to go back. In advanced settings, `r` clears an override and `Ctrl+U` clears input. Recording, mode and language apply immediately. Run `/reload` after saving advanced settings. RPC uses dialogs; print only displays settings.

### `/workspace-history status`

Inspect effective mode, workspace default, temporary override, recording, other open sessions, scope, usage and warnings. Switching modes does not clear history or redo. A new agent turn or successful independent navigation still invalidates redo.

Example: `⟲ wh:direct* · 3 ↷1`. The star marks a temporary override. The counts are changed turns on this branch and pending redos. `⚠` marks paused inherited writes, `⚠git` a Git change in the latest turn, `⚠nav` paths pending verification. `⟲ wh:off` means recording is off.

### `/workspace-history check`

Inspect retained file paths in this session without writing them. The report counts matches, changes and unverified paths, and reports activity conflicts and a pending journal. It accounts for the current branch and undone files, rebuilding candidates on reopen. Checks are limited by file, path, byte and time budgets. This is not a whole-workspace guarantee. It does not repair files or move the conversation.

Matching content is not permission to undo. Check the separate source counts on the current branch: tool matches, excluded external changes, shared paths and unverified changes. Counts are per turn, not unique paths. A later recorded peer write can invalidate a plan even if the bytes match.

### `/workspace-history recover`

Inspect the workspace first, then resume the file journal in the **original session**. Requires recording enabled, `fileRestore: true` and `review` or `direct`. This is not a general undo command and cannot repair Git operations. See [recovery and troubleshooting](#10-recovery-and-troubleshooting) first.

## 6. Configuration

### Where settings come from

1. **Local overrides:** except for session mode, the settings page saves to `config.json` in the workspace state directory. It takes precedence and does not edit the shared `.pi/settings.json`.
2. **Workspace settings:** edit `workspaceHistoryForPi` in the Git or `repo` root's `.pi/settings.json`, even when starting in a subdirectory. Run `/reload` after manual edits.
3. **Built-in defaults:** unset options use the tables below. Merge examples into the existing JSON rather than overwriting unrelated Pi settings.

Recording is workspace-wide. Other sessions recheck permission during capture, tool sampling and publication. Toggle it in settings: even a quick off/on cycle invalidates in-flight turns. Hand edits do not generate a new recording epoch. Disabling recording does not erase existing history.

Language precedence is local override, workspace setting, system locale (`LC_ALL`, then `LC_MESSAGES`, then `LANG`), then English. Chinese locales with Hant, TW, HK or MO use Traditional Chinese; other Chinese locales use Simplified Chinese. The TUI cycles through Simplified Chinese, Traditional Chinese and English.

### All 23 settings

Use positive integers for numeric settings. `Bytes` means bytes (1 MiB = 1048576 bytes); `Ms` means milliseconds. Valid positive integers above the maximum are clamped in workspace settings but rejected in the editor. Enter path lists as JSON arrays, not globs.

#### General settings

| Key | Type | Default | Values or maximum | Purpose |
| --- | --- | --- | --- | --- |
| `enabled` | boolean | `true` | `true`, `false` | Record new turns; disabling this also blocks restores |
| `mode` | string | `readonly` | `readonly`, `review`, `direct` | Workspace default; see [modes](#4-modes) |
| `language` | string | Auto | `zh`, `zh-Hant`, `en` | Extension UI language |
| `log` | boolean | `false` | `true`, `false` | Write `logs/workspace-history.log` (up to 1 MiB) |

#### File and conversation restores

| Key | Type | Default | Values or maximum | Purpose |
| --- | --- | --- | --- | --- |
| `fileRestore` | boolean | `true` | `true`, `false` | Allow file restores, Git rollback, tree sync and `recover`, subject to mode |
| `conversationRestore` | boolean | Inherit `treeRestore` | `true`, `false` | Allow commands to move the conversation |
| `treeRestore` | boolean | `false` | `true`, `false` | Allow files to follow Pi tree navigation |
| `undoDefault` | string | `ask` | `ask`, `files`, `conversation`, `both` | Bare `/undo` in `direct` mode |
| `gitActions` | boolean | `false` | `true`, `false` | Allow Git rollback plans, still subject to confirmation |
| `protectUserChanges` | boolean | `false` | `true`, `false` | Add safeguards for mixed edits and unknown origins |

#### Capture scope

| Key | Type | Default | Values or maximum | Purpose |
| --- | --- | --- | --- | --- |
| `untrackedFiles` | string | `no` | `no`, `agent`, `normal`, `all` | [Untracked-file policy](#untracked-file-policy) |
| `projects` | string[] | `[]` | Exact project names | Narrow `repo` scope; an empty list adds no filter |
| `rootFiles` | string[] | `[]` | Exact file paths | Extra loose files when starting at the `repo` root |

#### Performance and capture budgets

| Key | Type | Default | Values or maximum | Purpose |
| --- | --- | --- | --- | --- |
| `maxConcurrency` | integer | `8` | `16` | Parallel capture and Git concurrency, not a project count limit |
| `maxFileBytes` | integer | `16 MiB` | `128 MiB` | Per file, including old content read from Git |
| `maxTurnBytes` | integer | `64 MiB` | `512 MiB` | Total budget for data read and retained in one turn |
| `maxPathsPerTurn` | integer | `4096` | `100000` | Paths per turn |
| `turnTimeoutMs` | integer | `60000` | `300000` | Combined before/after capture time, excluding agent work |
| `gitTimeoutMs` | integer | `30000` | `300000` | Timeout per Git command |
| `maxGitOutputBytes` | integer | `16 MiB` | `64 MiB` | Combined stdout and stderr per Git command |

#### Quotas and retention

| Key | Type | Default | Values or maximum | Purpose |
| --- | --- | --- | --- | --- |
| `maxStoreBytes` | integer | `512 MiB` | `32 GiB` | Shared snapshot objects across all sessions |
| `maxStateBytes` | integer | `512 MiB` | `32 GiB` | Logical usage of the entire state directory |
| `retainSessions` | integer | `3` | Max safe integer | Session directories to keep, including the current one; active sessions are protected |

### Configuration examples

**Record and inspect:** these three values are defaults. You do not need a configuration file to use them.

```json
{
  "workspaceHistoryForPi": {
    "enabled": true,
    "mode": "readonly",
    "untrackedFiles": "no"
  }
}
```

**Everyday development:** show an undo menu, allow explicit conversation undo and keep `/tree` navigation independent of files.

- To sync files with navigation, set `treeRestore` to `true`.
- For conversation-only undo, keep `treeRestore: false` and set `fileRestore` to `false` and `undoDefault` to `"conversation"`.

```json
{
  "workspaceHistoryForPi": {
    "mode": "direct",
    "undoDefault": "ask",
    "fileRestore": true,
    "conversationRestore": true,
    "treeRestore": false,
    "gitActions": false,
    "protectUserChanges": true,
    "untrackedFiles": "agent"
  }
}
```

**Android multi-project review:** start at the `repo` root and capture just two projects and one loose file. Substitute actual manifest names. Omit `rootFiles` if unnecessary, or use `"projects": []` to keep the full startup scope.

```json
{
  "workspaceHistoryForPi": {
    "mode": "review",
    "protectUserChanges": true,
    "untrackedFiles": "agent",
    "projects": [
      "frameworks/base",
      "system/core"
    ],
    "rootFiles": [
      "build-all.sh"
    ]
  }
}
```

## 7. Git and Android repo

### Startup directory and project scope

| Where Pi starts | Default capture scope |
| --- | --- |
| In a plain Git repository with no `.repo/` at or above it | The current Git worktree |
| At the `repo` root containing `.repo/` | All projects listed in `.repo/project.list` |
| Inside a project | Only that project; the innermost one if nested |
| Below the `repo` root but outside every project | All listed projects; `rootFiles` is not active |

- The project list ignores blank lines and lines starting with `#`. Parent projects do not capture verified independent nested projects twice.
- `projects` accepts exact relative project paths in `repo` only. It can narrow but not expand the startup scope. When starting inside a project, a nonempty list must include it. Listing sibling projects does not bring them into scope.
- An unreadable or changed manifest, invalid name or unavailable project does not silently produce a restore with incomplete scope. Check `/workspace-history status`, resolve the cause and run `/reload`.

### Loose files at the workspace root

`rootFiles` applies **only when starting at the `repo` root**. Files outside projects are excluded by default. To protect `build-all.sh` or `scripts/env.sh`, use the allowlist in the [configuration examples](#configuration-examples).

- Use exact root-relative filenames, not directories, globs or paths outside the root. Entries must not overlap `.git`, `.repo`, state directories, nested Git worktrees or any project, including skipped ones. Invalid paths block initialization.
- A file may not exist yet. Undoing a recorded creation deletes it. Removing a name from the allowlist prevents restoring it from old history.
- These files have no Git actions. Diffs, menus and previews use workspace-relative paths without a synthetic project prefix.

### Git rollback

> [!CAUTION]
> `/undo --git` affects files, conversation and Git. Inspect the confirmation for each project. Pushed commits, branch changes and index updates can affect subsequent collaboration.

Requires `direct`, `fileRestore: true`, effective `conversationRestore: true`, `gitActions: true` and a verified end-of-turn position. Explicit conversation permission means `treeRestore` need not be on. The turn must contain applicable Git changes. RPC needs explicit `--git` and confirmation support; print cannot confirm.

| Action | Possible command | Key conditions and result |
| --- | --- | --- |
| Return to the previous branch | `git checkout --no-overwrite-ignore --no-guess --no-recurse-submodules <branch> --` | The old branch must still point to the recorded commit. A previously detached HEAD returns to the old commit detached |
| Undo same-branch commits | `git reset --soft <pre-turn-commit>` | No merge commits in the range. Move HEAD first, then handle files and index as planned. Possibly pushed commits or detached HEAD require extra confirmation |
| Restore the index | `git update-index -z --index-info` | The index changed and either HEAD moved or no files changed. Build and verify in a private `index.lock` before replacement |

Checkout and commit rollback require a clean worktree and index, including no untracked files. Conditions are rechecked around confirmation. Rollback disables Git hooks and never forces a checkout or runs `stash`, `clean` or `reset --hard`. Git commands shown after ordinary undo are suggestions only.

**Example: keep the new branch.** Start at A on `main`. The agent creates `feature/x`, edits files and commits B. If a normal checkout can fully restore the one affected repository:

- `/undo --with-conversation` stays on `feature/x` at B. The worktree may show uncommitted changes.
- After confirmation, `/undo --git` can return to A on `main`, keeping `feature/x` and B. Switching branches clears redo to avoid replaying B's files onto `main`.
- Checkout is refused if `main` advanced, `feature/x` moved away from B or conditions changed after confirmation. If navigation succeeded but Git failed, follow [recovery and troubleshooting](#10-recovery-and-troubleshooting).

## 8. Capture and safeguards

The extension records edits, additions, deletions, renames and permission changes for tracked files in scope. It stores symlink targets and binary content, but `/diff` does not show a text patch for binary files. It also observes HEAD, commits, the index, stash and merge or rebase state. **Observing a Git change does not mean it can be rolled back.**

### Untracked-file policy

`untrackedFiles` controls whether the extension saves **non-ignored** untracked file contents in a Git worktree, independently of `mode`.

| Value | Content saved | Change detection |
| --- | --- | --- |
| `no` (default) | No untracked content | Compare exact paths and metadata; creation of an untracked file cannot be undone |
| `agent` | Also save targets explicitly touched by Pi `write` / `edit` | Use the state before the first tool call; compare only paths and metadata for other untracked files |
| `normal` | Include visible untracked files, even those changed by shell commands | Start with Git's `normal` listing; request `all` if Git collapses untracked directories |
| `all` | Also include visible untracked files | Ask Git to enumerate individual files directly, without first requesting collapsed directories |

Both `normal` and `all` can read many files. With `no` or `agent`, observed changes to excluded paths or metadata flag a coverage gap. Identical metadata cannot prove identical content.

Ignored untracked content is excluded. A staged deletion does not authorize reading an ignored replacement at the same path. Files still tracked in the index remain tracked even if their names match ignore rules.

### Edit origin and user changes

These safeguards do not depend on `protectUserChanges`:

- Identifiable peer changes are excluded from ordinary restore targets. Paths touched by multiple sessions are marked as shared and cannot be automatically restored. `--path`, `--project` and `--allow-mixed` cannot bypass this. For turns with exclusions or overlaps, use a files-only restore of the eligible subset; Git rollback and tree file sync are unavailable for that turn.
- Shell, script and extension tool changes can still be captured. In multi-session work, unverified files require extra review in `direct` or a reviewed plan in `review`. Direct writes from older records without peer evidence also require confirmation. Prefer `--safe-only` where practical, but a tool match is not proof of sole authorship.

`protectUserChanges` is off by default. Enabling it adds checks for the origin of changes **during the turn**:

| Origin | Evidence | With protection enabled |
| --- | --- | --- |
| Tool-matched | Continuous fingerprints; actual bytes match the `write` input or expected `edit` result | Eligible for `--safe-only`, subject to normal checks |
| Mixed | Unexpected result, overlapping calls or discontinuous fingerprints | Blocked in `direct` and tree sync; extra approval in `review` |
| Unknown | No reliable expected result or insufficient evidence | `direct` and tree sync need interactive confirmation or refuse. In `review`, inspect and approve the plan |

The in-memory `edit` check supports unique, exact, non-overlapping replacements, UTF-8 BOM and consistent LF or CRLF. Fuzzy matches, mixed line endings, exceeded proof budgets and old `edit` evidence without result verification are treated as unknown. **A tool match does not prove authorship.**

To overwrite mixed edits intentionally, inspect `/diff --undo` or `/diff --redo` and the corresponding preview in `review`, then add `--allow-mixed` to the apply command, e.g. `/undo --files-only --apply=<digest> --allow-mixed`. It cannot be used in `direct`, during preview or with `--safe-only`.

Regardless of this switch, conflicts in content, file type or permissions **after the turn** block normal restores. `--allow-mixed` does not bypass that check.

### Capture failures and coverage gaps

- **No changes:** a verified empty turn may be skipped to find an earlier file target, but [writing across turns requires separate approval](#undo). Interruption and capture completeness are recorded independently. Unverified intervening turns block the write.
- **Partial record:** some changes were not covered. In `review`, inspect and approve the recorded files. In `direct`, explicitly select a path, project or tool-matched subset, or confirm interactively. Tree sync and Git rollback cannot cross that turn.
- **Failed capture or missing history:** when a complete snapshot cannot be trusted, the extension records a failure or gap marker where possible to block file undo across that boundary. Restarting does not remove a saved gap.

Typical causes include exhausted capture budgets, Git timeouts, read errors, hard links, special files, symlinked parent directories, changed submodules, index conflicts and special index flags (`skip-worktree`, `assume-unchanged`, `intent-to-add`). A read failure never means a file was absent.

For example, under `no`, an untracked file that existed before the turn and was later staged with `git add` cannot be treated as newly created. A leftover `REBASE_HEAD` alone does not create a change record. If files changed too, they can be restored but Git rollback for that repository is blocked.

## 9. Storage and performance

### State directory and session isolation

History lives under the **workspace root**, not Pi's global configuration directory. On first use, an existing `.agents/` selects `.agents/state/workspace-history-for-pi/`; otherwise the usual path is `.pi/agent/state/workspace-history-for-pi/`. An existing store is reused. If both exist, the extension refuses to choose automatically.

```text
workspace-history-for-pi/
├── config.json
├── activity-ledger.bin
├── objects/
├── logs/
└── sessions/<session-id>/
    ├── turns.jsonl
    ├── git-actions-journal.jsonl
    └── restore-journal.json
```

These are the main paths. Logs, configuration and journals appear as needed. `turns.jsonl` records turns, `git-actions-journal.jsonl` records Git actions, and `objects/` deduplicates content across sessions by SHA-256. When independent navigation invalidates redo, `redo-retired` stores the retired marker's digest without editing the conversation tree.

`/new` starts a separate session. Use `/resume` to access retained history in an older session. Startup cleanup follows `retainSessions` and skips directories still in use.

**Multiple terminals** share files, not session histories. With recording enabled, Pi `write` and `edit` targets in the workspace are registered by path digest in the existing `lease.json`, without activity filenames or content. There is no `session-config.json`. Claims last until settlement. Never remove an interrupted lease based on age; see offline maintenance below.

- One workspace-wide `activity-ledger.bin` stores hashed paths and session identifiers, sequence numbers, an epoch and integrity metadata, not raw paths, prompts or code. Activity and completed-write histories each retain at most 4,096 path slots (under 1 MiB combined). Evidence can veto a restore, never authorize one. Missing, corrupted or expired evidence blocks affected plans. Do not delete or replace the ledger by hand.
- Restores still check live leases. Git rollback can affect other paths and is blocked by any registered peer edit. Startup defers optional pruning on restore lock contention. Actual restore transactions and shared configuration writes still need coordination; retry if busy.
- A busy restore lock, unsafe path, exhausted quota or damaged lease can prevent registration. Check the warning before retrying. Only cooperating sessions on compatible versions can detect each other. This cannot identify every shell, editor or external write and is not filesystem isolation.

> [!WARNING]
> The state directory may contain uncommitted source and sensitive content. Do not share it, commit it or let untrusted users write to it or its ancestors. Its `.gitignore` ignores everything inside, so cleaning ignored files can also delete history.

- **Permissions:** the extension creates private directories with mode 0700 and files with mode 0600. It tightens permissions where possible. Ownership and mode bits alone do not establish path safety.
- **Filesystem:** the store requires SQLite locking and hard links for journal publication. Creating a restored file also requires hard links at the destination. Unsupported operations fail rather than falling back to an overwriting rename.

### Quotas

- `maxStoreBytes` limits snapshot objects only. Turn and Git action logs have an independent combined limit of 128 MiB, with per-session limits of 16 MiB for turns and 4 MiB for Git actions.
- `maxStateBytes` covers the state directory, including objects, logs, configuration and rescue copies. Logical usage is not physical disk usage. Allow space for blocks, inodes, accounting and atomic replacements.
- Management writes such as journal progress and lease closure can temporarily exceed logical quota to finish safely. Subsequent ordinary writes are refused. Failed writes may overstate usage until offline `gc` reconciles it.

### Capture and preview costs

The first tool call waits for the initial snapshot; the first model request does not. The end of a turn also checks affected paths and the index, even on a clean repository. Tool fingerprint reads and untracked paths count against budgets. Intermediate fingerprints are compared only in memory.

`maxConcurrency` controls parallelism, not the total project count. `retainSessions` controls retention, not the capture budget. See [configuration](#6-configuration) for limits.

`/diff` has separate display limits: 1 MiB across both versions of a file, up to 256 paths and up to 256 KiB or 4000 patch lines. A truncated preview or omitted paths do not imply missing snapshots.

## 10. Recovery and troubleshooting

Restores check the full plan, then write files one at a time and record progress. Some files may already have changed when the disk fills or a process stops.

Locks coordinate cooperating Pi processes, not editor saves. If concurrent writes are unacceptable, inspect diffs only or use an independently isolated environment. Linked Git worktrees still share repository metadata. An automatic backend remains a [design proposal](docs/worktree-backend.md).

### Identify the journal first

1. Stop other writers. Preserve evidence and inspect files, branches, commits and index. Do not simply delete journals or lease files.
2. If `git-intent.json` exists at the state root, a Git operation may be incomplete. It can block initialization, writes, recovery and cleanup. Inspect manually; `recover` neither clears nor replays a Git intent.
3. For `sessions/<session-id>/restore-journal.json`, inspect the transaction and run `/workspace-history recover` in the original session. An unfinished restore in another session blocks new restores.

| File transaction | After a failure or interruption |
| --- | --- |
| Journal v2 (direct) | Resume forward from recorded progress; no automatic rollback |
| Journal v3 (review), `apply` | Resume applying after a process interruption. A caught write failure attempts to switch to compensation |
| Journal v3 (review), `compensating` | Restore pre-write contents in reverse order. Only verified states are handled; an external edit stops compensation and leaves the journal |

The initial journal is staged, synced and verified before publication without overwriting an existing transaction. Interrupted file creation only cleans up temporary links proven to belong to that transaction. Preserve evidence for manual inspection if a journal is corrupt, names or identities differ, or extra hard links exist.

### Upgrades and offline maintenance

Before upgrading, close old sessions and back up the state directory. Never share a writable store with an old version lacking session leases (`lease.json`, `lease.lock`). Do not downgrade to a version that cannot validate `pendingLink` while a transaction is pending. Old history without verified turn anchors is for diffs only.

Close every Pi session using the workspace. From the extension checkout run `node scripts/maintenance.ts` followed by the arguments below. `ROOT` is the absolute workspace path. The state directory must already exist.

| Arguments | Purpose |
| --- | --- |
| `gc ROOT` | Reclaim objects no record references. Refused when a session may be live, or the state is ambiguous or corrupt. |
| `inspect-tail ROOT SESSION_ID` | Check whether the end of `turns.jsonl` is damaged; prints the number of valid records and the digest of the whole file, never prompts or file contents. |
| `repair-tail ROOT SESSION_ID DIGEST` | Repair the damaged tail only if the digest matches; the original is saved first as `turns-damaged-*.bak`. Refused while a restore journal or Git intent is pending. |
| `release-crashed-lease ROOT SESSION_ID` | After confirming the old process exited, mark its leftover lease closed; it cannot steal a lock held by a live process. |
| `resume-prune ROOT` | Finish an interrupted session cleanup. |

Offline `gc` can reconcile usage and reclaim verified unpublished journal stages. It does not sweep worktree temporary files lacking valid transaction evidence.

## 11. FAQ

| Question | What to check first |
| --- | --- |
| Why does `/undo` report read-only mode? | Check the effective mode with `/workspace-history status`. Check session mode, the workspace default and any pause warning. |
| Why is the conversation still there after undo? | Files-only undo leaves it in place. To move both next time, use `/undo --with-conversation` in `direct`. |
| Why do `/diff` and `/diff --undo` show different turns? | The first follows conversation history; the second skips undone files. See the [port example](#diff). |
| Why did files not follow `/tree`? | Check `direct`, `fileRestore`, `treeRestore` and history coverage. Enabling `conversationRestore` alone is not enough. |
| Why is `/redo` unavailable? | A new prompt or independent navigation invalidates redo. If a file conflicts, preserve the external edit rather than forcing a write. |
| Why did undo leave a new file behind? | The default `no` does not retain untracked content. Choose a [capture policy](#untracked-file-policy) for future turns; it cannot fill in old snapshots. |
| Why is a change marked mixed? | The tool result differed from the expected bytes or fingerprints were discontinuous. Inspect the diff; `/undo --files-only --safe-only` excludes the entire affected file. |
| Why does Git show changes after undo? | Ordinary undo moves neither HEAD nor the index. Check the branch, commits and worktree before considering any reset. |
| Why is only one Android project visible? | Check the startup directory and `projects`. Start at the `repo` root for multiple projects. |
| Why do I see `/undo:1` and `/undo:2`? | Pi suffixes every duplicate when extensions or prompt templates share a command name. Check the startup warning for this extension's name or disable the conflict. |
| Can I also use `pi-undo-redo`? | Not recommended. Known conflicts block conversation undo and tree sync. No detected conflict does not rule out other writers. |
| Interrupted restore or low disk space? | [Inspect the journal](#10-recovery-and-troubleshooting) first. To reclaim unreferenced objects, close all relevant sessions before offline `gc`. |

## 12. Development and testing

Run these commands in the extension checkout using a POSIX shell. Some tests assert Chinese UI messages, so use the release script's locale for standalone test runs:

```sh
npm install
npm run typecheck
LC_ALL=zh_CN.UTF-8 npm test
npm run verify:release
```

Real-host tests require Pi SDK 1.8.x. They use `PI_TEST_HOST_ROOT` first, otherwise the peer dependency or `pi` on `PATH`. If discovery finds the wrong version, specify the directory containing the SDK's `package.json`:

```sh
PI_TEST_HOST_ROOT=/path/to/pi-coding-agent npm run verify:release
```

`verify:release` runs the type checker and tests with a temporary home, isolated Pi configuration and `LC_ALL=zh_CN.UTF-8`. Required checks cover real SDK navigation and file contents, terminal rendering, cross-process exclusion and recovery from disk errors. An empty suite, skipped tests, missing required cases or failed checks fail the release. Multi-process SDK tests use IPC barriers for session modes, read-only and writing turns, and peer startup and writes during menu waits.

For performance diagnostics run `node scripts/probe.ts /path/to/workspace`. It measures scope discovery, one parallel status pass and samples up to five projects, not a complete turn capture. Use disposable repositories for recovery drills.
