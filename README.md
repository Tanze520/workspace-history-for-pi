# workspace-history-for-pi

**English** | [中文](README.zh.md)

A [pi](https://pi.dev) extension: start pi in **any directory of a repo / git workspace** to use `/undo`, `/redo` and `/diff` for workspace changes observed during agent turns.
It records *which files each turn changed and their before/after contents* per sub-project instead of snapshotting the whole tree, so:

- Examines Git-reported candidate paths in parallel across projects instead of hashing the whole workspace
- Native support for the `repo` layout (`.git` is a symlink into `.repo/projects/*.git`); plain git projects work the same way
- **Does not add model tools or inject history into model context**: slash commands and lifecycle hooks use local history and custom session entries
- File restore writes working-tree files; **Git write commands** are reserved for explicit Git rollback via `/undo`

## Commands

| Command | What it does |
|---|---|
| `/undo [--files-only\|--conv-only] [--git]` | Undo the latest eligible changed turn on the current branch. In TUI, choose **Files + conversation / Conversation only / Files only** when conversation undo is available; otherwise only file undo is offered. **[4] Files + conversation + git state** is offered when conversation undo is available, `gitActions` is enabled and the turn recorded Git changes. Flags select the mode only outside TUI. |
| `/redo` | Redo the last undo (same mode; git actions are not redone) |
| `/diff [n]` | Show the n-th most recent turn **with file changes on the current branch** (default 1): file list with +/- line counts, then a scrollable patch viewer in TUI (`↑↓`/`j k` scroll, `Space`/`b` page, `Esc`/`q` close). |
| `/workspace-history on\|off\|lang zh\|en\|status` | **Project-local** toggle and language (no argument = status). `off` stops new recording, cancels unsettled observations and disables `/undo`, `/redo` and `/tree` file sync; `/diff` still works. `lang zh\|en` (alias `language`) switches the UI language immediately |
| `/workspace-history recover` | Resume a pending **file** restore for the current session while history is enabled. Checks the remaining operations; a conflict stops recovery and leaves the journal. |
| `/tree` *(pi built-in, extended)* | Navigating the conversation also restores files. You are asked only if something changed: Files + conversation / Conversation only / Cancel; on a dirty conflict it degrades to conversation only. Never runs git actions |

Tab completion is provided for `/undo` flags and `/workspace-history` subcommands (`on`, `off`, `status`, `recover`, `lang zh`, `lang en`, `language zh`, `language en`).

Outside TUI, `/undo` defaults to files + conversation (files only if conversation undo is unavailable). `--files-only` or `--conv-only` selects that mode; `--git` opts into Git rollback when eligible in the default combined mode. `/tree` follows files automatically unless there is a conflict. `/diff` lists files; an RPC client with UI support can choose a file and receive the patch in a notification.

Footer status: `⟲ wh:<turns on this branch>`, `⟲ wh:3 ⚠git` (latest turn changed git state), `⟲ wh:off`.

## Scope and storage

- With an ancestor `.repo/project.list`, use the deepest listed sub-project containing the current directory, or all valid listed projects if outside them. Without that list, use the enclosing Git worktree. If no projects qualify, `/workspace-history status` reports why.
- State paths are built from the workspace root (the `repo` root or the Git worktree root): `.agents/state/workspace-history-for-pi/` if `.agents/` exists, otherwise `<CONFIG_DIR_NAME>/agent/state/workspace-history-for-pi/` (`CONFIG_DIR_NAME` is normally `.pi`). `stateDir` cannot be overridden in settings; existing directory symlinks still apply.
- The extension attempts to create a state-directory `.gitignore` containing `*` to hide untracked state files from normal `git status`.

```
<stateDir>/
├── .gitignore                 # *
├── config.json                # written by /workspace-history on|off|lang (project-local)
├── objects/<sha256[0:2]>/<sha256>   # content-addressed: before/after contents, compressed index snapshots
├── sessions/<sessionId>/
│   ├── turns.jsonl            # one TurnRecord per turn
│   ├── restore-journal.json   # present while interrupted; detected on restart, resumed only via recover
│   ├── git-actions-journal.jsonl  # attempted Git commands and their results
│   └── rescue/<time>/<project>/...    # rescue copy taken before git actions (all dirty files + index listing)
└── logs/workspace-history.log # only when settings.log = true
```

For trusted projects, `<CONFIG_DIR_NAME>/settings.json` → `workspaceHistoryForPi` accepts `enabled` (true), `gitActions` (true), `untrackedFiles` (`all` by default, or `normal`), `gitTimeoutMs` (30000), `retainSessions` (3), `maxConcurrency` (8), `log` (false), and `language` (`zh` or `en`).
Toggle priority: `config.json` (written by the command) > trusted project settings > default on.
Startup prunes older session directories according to `retainSessions`, except those with a pending restore journal. Shared blobs are not pruned by this setting.

## Language (English / 中文)

- The UI is bilingual; `/workspace-history lang zh|en` (alias `language`) switches **immediately** and persists in the project-local `config.json`
- Language priority: `config.json` (command) > trusted project settings > system locale (`LC_ALL` / `LC_MESSAGES` / `LANG`; Chinese locales → Chinese, other locales → English) > default Chinese
- The `/diff` viewer wraps and truncates by terminal display width (CJK / fullwidth = 2 columns)
- Command descriptions are fixed at registration; changing the UI language does not re-register the commands
- Git commands, file paths and diff contents are not affected by the language

## What is recorded

At turn start, a background observation reads Git status and saves snapshots of paths that are already dirty, along with HEAD, local branch tips, the index fingerprint and the stash pointer. Tool calls wait while this observation is pending.
At settlement, the extension compares candidates from the before and after status and any HEAD change, checking content hashes, types and known modes. Before content comes from the start snapshot if present; otherwise from the old HEAD tree if HEAD moved, or from the starting stage-0 index if not. Paths with unreadable index blobs are skipped.
Commit candidates are commits reachable from final HEAD but not from initial HEAD or the initial local branch tips. Pushed status is inferred from local remote-tracking refs. The record also includes the safe reset target when known, merge count, index changes and snapshot, and in-progress/stash indicators.
Changed turns from completed observations are persisted to `turns.jsonl`; failed observations may leave no record. The session gets a `wsfp:turn` summary entry without path lists; redo state uses a separate custom entry.

## Safety boundaries

**Read-only observation** uses Git queries such as `status` (optional locking disabled), `ls-files`, `for-each-ref`, `diff` and `rev-list`.

**Git writes are opt-in**: choose `/undo` option **[4]** in TUI, or pass `/undo --git` outside TUI. With a UI, the planned operations require individual confirmations; without a UI, there is no prompt. The only Git write commands are defined in `src/git-actions.ts`:

| Item | Trigger | Checks during planning or execution | Command |
|---|---|---|---|
| Undo commits | The turn recorded new commit candidates | The safe `resetTarget` must be an ancestor of the final commit; current HEAD must still match the final ref and commit; merges are refused; pushed commits or a detached HEAD trigger an extra confirmation with UI | `git reset --soft <resetTarget>` |
| Switch back to the branch | The HEAD ref changed during the turn | The pre-turn commit must exist; if the original branch still exists, its tip must match that commit; dirty paths must belong to the turn or its pre-turn dirty set | `git checkout -f <ref\|sha>` |
| Restore the index | The index changed and a snapshot exists | Preflight checks the end-of-turn fingerprint; execution rechecks the expected fingerprint after any preceding Git moves and verifies the resulting index | `git update-index -z --index-info` |

Order: plan checks and any confirmations → rescue copy when dirty files exist → undo commits → switch branches → restore turn files and the protected pre-turn dirty set → restore and verify the index, as applicable. A refusal or failure stops later work, but earlier writes may remain. Executed Git commands and their results go to `git-actions-journal.jsonl`. Branch refs created by `repo start` / `checkout -b` are not deleted.

Files that were already dirty before a turn but unchanged by the agent form a separate protected set: ordinary undo does not count them as agent changes, while full Git rollback replays their snapshots after checkout. A later user edit to any protected file refuses the operation before any Git write.

**File restore** (`src/restore.ts`) writes working-tree files, not Git metadata. Files can be replaced via temp file + rename, modes and symlinks restored, and paths unlinked; it never recursively deletes worktree directories. Paths must stay inside the project, contain no `.git` component and have no symlink ancestors. Content, type and mode are checked at preflight and before each operation.

The journal stores relative paths and never resumes automatically. `/workspace-history recover` rebinds projects, checks pending file operations and can recognize writes completed before the journal was updated. It does not complete Git rollback, conversation navigation or redo updates. Recover before starting another file restore, which can replace a pending journal.

## File map (for review)

```
extensions/index.ts   entry point, wiring only (CONFIG_DIR_NAME from pi's public exports)
src/controller.ts     hooks + commands; before_agent_start starts observation, settled/shutdown await persistence
src/capture.ts        per-turn before/after observation → TurnRecord
src/restore.ts        plan, dirty check, file restore, restore journal
src/git-actions.ts    Git rollback plans and the three Git write commands
src/git.ts            Git runner and read-only helpers (child_process, Buffer, -z parsing)
src/workspace.ts      scope resolution (.repo/project.list, git toplevel)
src/config.ts         storage directory, toggle, settings
src/store.ts          blob store, turns.jsonl, journals, rescue, cleanup
src/diff.ts           /diff statistics and patches
src/ui.ts             choice dialogs / [4] / confirm / status / viewer
src/i18n.ts           zh/en string table t(), language detection and switching
src/types.ts util.ts logging.ts
tests/                node --test; includes context-guard, real Git safety regressions, lifecycle races, RPC, SHA-256, journals and i18n
scripts/probe.ts      read-only probe of a real tree: scope, storage path, timings
```

Tests: `npm test`; type checking: `npm run typecheck`.
Probe: `node scripts/probe.ts /path/to/workspace`.

## Known limits

- Covers Git-reported paths and paths affected by HEAD changes. Ignored untracked build outputs are not recorded; `untrackedFiles: normal` can omit files within untracked directories. Changes made concurrently during a turn cannot be distinguished from agent edits.
- Without opting into Git rollback, undo does not run Git write commands and may suggest manual Git commands.
- `/tree` navigation never runs git actions (replaying git state across many turns is too complex); it only restores files
- If you changed the same file between turns → `/undo` refuses (dirty check) instead of overwriting your edit
- In a plain git project the state directory is inside the worktree (self-ignored), so `git clean -fdx` deletes it; back up important history
- Non-UTF-8 file names are not guaranteed.
- Commit rollback requires a safe `resetTarget`; stash and in-progress Git states are not replayed.
- Installing alongside `pi-undo-redo` / `pi-workspace-history` produces `/undo:1` `/undo:2` suffixes; remove them first

## Try and install (after review)

Requires Git, Node.js ≥ 22.19, and Pi (`@earendil-works/pi-coding-agent`) ≥ 1.2.0.

```bash
# try without installing (this run only)
pi -e /path/to/@workspace-history-src/extensions/index.ts
# install as a local package (adds to packages in ~/.pi/agent/settings.json)
pi install /path/to/@workspace-history-src
# or straight from GitHub
pi install git:github.com/Tanze520/workspace-history-for-pi
```
