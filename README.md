# workspace-history-for-pi

**English** | [中文](README.zh.md)

This pi extension adds `/diff`, `/undo`, and `/redo` for file changes in plain Git repositories and Android `repo` workspaces. It compares a snapshot from before an agent run with one from after it. It can tell what changed, but not whether the agent, your editor, or another pi process changed it. **Do not rely on it as a backup.**

## Example: the port changed from 8080 to 9090

Suppose the agent changes the port in `server.conf` to `9090`. Use `/diff` to see what changed without changing your working files. When you undo, **files, conversation, and Git are separate**:

| Undo mode | Port in the file | pi conversation | Git branch, commits, and staging area |
|---|---|---|---|
| Files only | Back to `8080` | That turn stays | Unchanged |
| Conversation only | Still `9090` | Back to before your prompt | Unchanged |
| Files + conversation | Back to `8080` | Back to before your prompt | Unchanged |

The table shows successful outcomes. If you edit the port to `7777` after the agent set it to `9090`, the extension sees that the file no longer matches its record and refuses to overwrite your edit.

A successful undo that includes the conversation moves you back to before your prompt. If the client has an input box, the extension puts the original prompt there, but **does not send it**.

## Everyday commands and defaults

| Command | What it does |
|---|---|
| `/diff [n]` | Show the nth most recent record with file changes on the current conversation branch. Omit `n` for the latest. |
| `/undo` | Undo the latest eligible turn on this conversation branch. With no arguments, the interactive terminal offers only the modes that are available; print and RPC default to **files only**. |
| `/redo` | Replay the most recent eligible undo, if you are still at the expected conversation position. A new prompt or manual branch navigation invalidates redo. Git actions are not replayed. |
| `/workspace-history status` | Show the selected repositories, root-file allowlist, state location, tree policy, and latest warning. |
| `/workspace-history off`, `/workspace-history on` | Turn this project's recording and restoration off or on. Off still lets you view old changes with `/diff`. It does not delete history or immediately stop background capture in another running session. |
| `/workspace-history lang zh`, `/workspace-history lang en` | Set the project's display language. |

If another extension also provides `/undo`, `/redo`, or `/diff`, use `/workspace-history undo`, `/workspace-history redo`, or `/workspace-history diff` to address this one directly. **Different command names do not stop both extensions from writing files.**

Pi must trust the project first. Otherwise this extension does not run Git or create history. The extension does not add snapshots to model requests, change the system prompt, or register model tools. **Git rollback is off by default, but files-only undo still changes files on disk.** Use `/diff` if you only want to look.

### Transition safety controls

The safe defaults are `mode: "observer"`, `untrackedFiles: "no"` and `shortCommands: false`. They capture history without permitting this extension to restore files, move the conversation, run Git actions or recover a journal. The recommended privacy-conscious configuration is therefore already the default:

```json
{
  "workspaceHistoryForPi": {
    "mode": "observer",
    "untrackedFiles": "no"
  }
}
```

`observer` is a write policy, not the `enabled` recording switch. Capture, `/diff`, `/workspace-history status` and file-only `/undo --dry-run` remain available. An unfinished journal is still reported, but observer mode does not continue it. With `shortCommands: false`, use the `/workspace-history ...` form; `/undo`, `/redo` and `/diff` are registered only when short commands are explicitly enabled.

Use `/undo --dry-run` or `/undo --files-only --dry-run` to run the full file precondition and blob checks and print every planned create, replace and delete operation with a plan digest. The digest identifies the preview; it does not authorize a later write. Conversation and Git dry-run modes are not yet supported, and execution always requires fresh validation.

`untrackedFiles: "no"` excludes untracked file contents from capture and restoration. A new untracked file therefore is not deleted by undo, but its creation cannot be undone through this extension either. If an excluded file already existed before a turn and is later added to the Git index, capture fails closed instead of treating it as absent. Old records without a recorded policy are shown as `unknown`.

For the old command and undo behavior, explicitly set `mode: "legacy"`, `untrackedFiles: "all"` and `shortCommands: true`. For reviewed files-only writes, use `mode: "restore"` instead: run `/workspace-history undo --files-only --dry-run`, then `/workspace-history undo --files-only --apply=<digest>`. Redo uses the same two-step flow. A wrong or stale digest is refused, and execution repeats all preconditions. The current restore mode intentionally does not support conversation or Git compound writes; those remain available only in legacy mode while their transaction protocol is upgraded.

### When can I undo the conversation?

`/tree` is pi's built-in conversation navigator. This extension does not replace it. With the default `treeRestore: false`, this extension neither restores files on `/tree` navigation nor offers its own conversation undo.

Set `treeRestore: true` under `workspaceHistoryForPi` in the workspace root's `.pi/settings.json` only if **this is the only extension responsible for restoring files**. The same switch enables both conversation undo and file restoration on `/tree`; it does not enable one on its own. Before undoing the conversation, the extension also checks where to go back. It blocks known conflicts, but failing to detect a conflict does not mean no other extension can write files.

- Use `/undo --files-only`, `/undo --conv-only`, or `/undo --with-conversation` to choose explicitly.
- With tree restoration enabled, suppose two turns set the port to `9090` and then `9999`. Use `/tree` to go back to the end of the first turn: in the interactive terminal, choose files + conversation to get `9090` back. If the file check finds a conflict, continue with the conversation only or cancel. When a non-interactive client triggers tree navigation, there is no menu: on a conflict, the extension skips file restoration and shows a warning. Tree restoration does not switch Git branches.
- If navigation is cancelled, this extension writes no files. If the conversation has already moved and file restoration then fails, the extension reports partial completion.

## Git undo: return to `main`, keep `feature/x` and its commit

Say you started on `main` at commit **A**. The agent created and switched to `feature/x`, changed five files, and made commit **B**. A normal files + conversation undo does not switch branches: the files can return to their old contents while Git stays on `feature/x` at B, so Git may show uncommitted changes.

If you choose files + conversation + Git rollback, and the turn only touched one Git repository that can be restored with a normal checkout:

- You switch back to `main` at **A**. The normal checkout restores the files and the index (staging area).
- `feature/x` still points at **B**. **The branch and commit are not removed.** This action is not added to `/redo`, and old redo entries are cleared so they cannot replay B's files on `main`. To continue working on B, check the worktree and switch to `feature/x` yourself.
- If `main` has advanced to **C**, `feature/x` no longer points at **B**, or there are later edits or staging changes, the extension refuses to switch. It does not force checkout. If the conversation has already moved and Git then fails, the extension tells you that only part of the undo succeeded.

This option is off by default. To use it:

1. In the trusted project's `.pi/settings.json`, set both `treeRestore` and `gitActions` to `true` under `workspaceHistoryForPi`. Keep only one extension in charge of restoring files.
2. The menu offers it only when the turn recorded a change in the current branch or commit, new commits, or staging, and the conversation position can be checked. **Seeing the option does not guarantee it can run**: the extension checks the actual state before and after confirmation.
3. Outside the interactive terminal, pass `/undo --git` explicitly and use a client that can confirm.

This example only switches branches. **Other Git undo cases may move a local branch to a different commit or change the staging area**, so read the confirmation before proceeding.

## Where you start pi determines what is recorded

- **Plain Git:** If there is no enclosing `.repo/`, use the current Git worktree.
- **Android `repo`:** From the root, use the repositories listed in `.repo/project.list`. From inside a listed repository, use just that one; if repositories are nested, use the innermost match. If the list is broken, has changed, or points to an unavailable repository, the extension will not restore only the part it can see. Check `/workspace-history status`, fix the issue, and reload.
- **Files at the repo root:** Files like noddy's `build_f136.sh` are outside every listed repository, even when pi starts at the root. To record one, name it in the trusted workspace root's `.pi/settings.json`:

```json
{
  "workspaceHistoryForPi": {
    "rootFiles": ["build_f136.sh"]
  }
}
```

This allowlist **only applies when pi starts at the repo root**. No Git commands are run for these files. Use exact relative file paths, not directories, globs, Git metadata, state paths, paths outside the workspace, or paths inside a listed project. An old record cannot authorize restoring a file that was removed from the allowlist. Sub-project capture includes untracked files that Git does not ignore by default; ignored files are outside ordinary capture.

## Capture costs and limits

The first tool may wait for the before snapshot. At the end of the turn, the extension also inspects candidate files and Git indexes. A large clean index still takes time to inspect. **One `git status` timing is not the cost of a complete turn.** If a limit is hit or a required file or Git object cannot be read, the turn may have no usable history. The extension will not treat an unreadable file as one that never existed. A stale `REBASE_HEAD` alone does not produce an undoable turn.

| Project setting (`workspaceHistoryForPi`) | Default | What it limits |
|---|---:|---|
| `maxFileBytes` | 16 MiB | A single captured file |
| `maxTurnBytes` / `maxPathsPerTurn` | 64 MiB / 4096 | Bytes and paths captured per turn |
| `turnTimeoutMs` | 60000 ms | Before/after observation combined, not the agent's work time |
| `gitTimeoutMs` / `maxGitOutputBytes` | 30000 ms / 16 MiB | Time and combined stdout + stderr per Git command |
| `maxConcurrency` | 8 | Concurrency, configurable up to 16 |
| `maxStoreBytes` | 512 MiB | Shared snapshot objects |
| `maxStateBytes` | 512 MiB | Logical contents of the whole state directory, including configuration, logs, journals, rescue copies and atomic-replacement headroom |
| `retainSessions` | 3 | Session retention; not permission to remove a live session |

Other settings include `enabled`, `language`, `log`, and `untrackedFiles`. Diff previews have their own limits, such as 1 MiB across both versions of one file, up to 256 paths in the list, and up to 256 KiB / 4000 lines of patch output. **A shortened preview does not mean a snapshot is missing.**

## Where history lives and what to do after an interruption

State lives under the **workspace root**, not in pi's global configuration directory. On first use, an existing `.agents/` selects `.agents/state/workspace-history-for-pi/`; otherwise the extension uses `.pi/agent/state/workspace-history-for-pi/`. An existing state directory is reused. If both exist, the extension will not choose one for you.

State can contain sensitive uncommitted files. Do not share or commit it. A cleanup that removes Git-ignored files can remove it, too. Use a local filesystem that supports Node's built-in SQLite file locks. On POSIX, unsafe group- or world-writable parents above the state directory are refused, not silently fixed. History and action logs have separate limits; old rescue copies and filesystem overhead do not count toward `maxStoreBytes`. They do count toward `maxStateBytes`, except for a small fixed accounting allowance and filesystem block/inode overhead. Failed writes may conservatively over-count until offline GC reconciles usage. Physical free-space checks remain separate. Admitted journal progress and lease-close management writes may exceed the logical quota to finish safely; subsequent ordinary writes are refused.

**A restore is not all-or-nothing.** The extension checks first, then replaces files and records progress one at a time. Files-only writes in `restore` mode use Journal v3 and pin the pre-write contents as rescue references. On failure, the extension tries to compensate the applied prefix in reverse order, but only while each file still exactly matches this transaction's target. A third-party edit stops compensation and preserves a `compensating` journal for explicit recovery. Legacy mode retains the v2 continue-only behavior. If the disk fills while writing the third file, the first two might already have been restored, and compensation itself can also fail. Locks coordinate cooperating pi processes, not your editor. If you cannot risk overwriting a concurrent edit, stick to `/diff` or restore files in a separate worktree. The optional isolated backend remains design-gated; see `docs/worktree-backend.md`.

| Journal | What to do |
|---|---|
| `restore-journal.json` | File-restore progress. Inspect the worktree, then run `/workspace-history recover` in the original session to **continue**, not roll back. A different session's unfinished file restore blocks new restores in the same workspace. Any explicitly completed recovery invalidates redo entries rather than reconstructing uncertain undo/redo intent. |
| `git-intent.json` | A Git rollback may be partial, and the intent can block writes, cleanup, or startup. Keep it and manually check refs, the index, and files. `recover` does not clear or replay Git intent. |

**Upgrading:** Close old sessions and back up their state first. This version uses a session lease to track which sessions still use the history. Do not let an older version without this protection write to the same state directory at the same time. Old records without a verified link to their turn are for `/diff` only, not automatic undo or redo, even in files-only mode.

**Offline maintenance:** Close all pi sessions, then run `node scripts/maintenance.ts` from the extension checkout with one of these arguments. Do not delete journals or leases just to clear an error.

| Arguments | Purpose |
|---|---|
| `gc ROOT` | Reclaim unreachable objects. Active, ambiguous, or corrupt state blocks collection. |
| `inspect-tail ROOT SESSION_ID` | Inspect a damaged history tail. Reports the count and digest without printing prompts or file contents. |
| `repair-tail ROOT SESSION_ID DIGEST` | Repair a damaged tail after checking the digest. Saves the original first. |
| `release-crashed-lease ROOT SESSION_ID` | Reconcile a stale lease after confirming the old process exited. Cannot steal a live lock. |
| `resume-prune ROOT` | Reconcile an interrupted session cleanup. |

Use the absolute workspace path for `ROOT`.

## Try without installing

Requires Git and Node ≥ 22.19. The real-host check uses pi 1.8.0; that is not a test result for other pi versions. Use a disposable repository and temporary pi settings:

```sh
cd /path/to/disposable-workspace
trial_agent_dir=$(mktemp -d)
PI_CODING_AGENT_DIR="$trial_agent_dir" pi --no-extensions -e /absolute/path/to/workspace-history-for-pi/extensions/index.ts
```

Trust only the project you intend to try. After reviewing and testing it, you can install with `pi install /absolute/path/to/workspace-history-for-pi` from a checkout or `pi install git:github.com/Tanze520/workspace-history-for-pi` from GitHub.

## Development and validation

From the extension checkout:

```sh
npm install
npm test
npm run typecheck
PI_TEST_HOST_ROOT=/path/to/pi-coding-agent npm run verify:release
node scripts/probe.ts /path/to/workspace
```

The POSIX release gate checks conversation positions and file contents with the real pi 1.8.0 SDK, real terminal width, locks across two processes, and recovery from injected disk errors in temporary directories. Type-check failures, skipped tests, or missing critical checks fail the gate. Do not test recovery failures in your daily workspace.
