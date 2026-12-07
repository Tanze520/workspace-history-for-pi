# workspace-history-for-pi

**English** | [中文](README.zh.md)

A [pi](https://pi.dev) extension: start pi in **any directory of a repo / git workspace** and get `/undo`, `/redo` and `/diff` for every agent turn.
It records *which files each turn changed and their before/after contents* per sub-project instead of snapshotting the whole tree, so:

- ~**30 ms** per turn on a 14 GB / 60k-file repo workspace (parallel `git status`); only changed files are hashed
- Native support for the `repo` layout (`.git` is a symlink into `.repo/projects/*.git`); plain git projects work the same way
- **Never enters the model context** (only registers commands; records are `appendEntry` custom entries)
- **The only path that writes to your repository** is `/undo` option **[4]**, item by item after confirmation, with exactly three write commands (see below)

## Commands

| Command | What it does |
|---|---|
| `/undo [--files-only\|--conv-only] [--git]` | Undo the latest agent turn that changed something. In the TUI you choose: **Files + conversation / Conversation only / Files only**; if the turn touched HEAD / commits / the index, a fourth option **[4] Files + conversation + git state** is added |
| `/redo` | Redo the last undo (same mode; git actions are not redone) |
| `/diff [n]` | Show the file changes of the n-th most recent agent turn (default 1): file list with +/- line counts, then a scrollable viewer in the TUI (`↑↓`/`j k` scroll, `Space`/`b` page, `Esc`/`q` close) |
| `/workspace-history on\|off\|lang zh\|en\|status` | **Project-local** toggle and language (no argument = status). `off` stops new recording, cancels unsettled observations and disables `/undo`, `/redo` and `/tree` file sync; `/diff` still works. `lang zh\|en` (alias `language`) switches the UI language immediately |
| `/workspace-history recover` | Explicitly resume an interrupted restore after rebinding the project and checking every remaining operation; conflicts preserve the journal and workspace |
| `/tree` *(pi built-in, extended)* | Navigating the conversation also restores files. You are asked only if something changed: Files + conversation / Conversation only / Cancel; on a dirty conflict it degrades to conversation only. Never runs git actions |

Tab completion is provided for `/undo` flags and `/workspace-history` subcommands (`on`, `off`, `status`, `recover`, `lang zh`, `lang en`, `language zh`, `language en`).

Print / RPC: `/undo` defaults to "files + conversation"; without `--git` it **never** runs git actions; `/tree` navigation follows files automatically and skips them with a notice on a dirty conflict. Only TUI uses the scrolling patch viewer; RPC returns textual patches through notifications.

Footer status: `⟲ wh:<turns on this branch>`, `⟲ wh:3 ⚠git` (latest turn changed git state), `⟲ wh:off`.

## Scope and storage

- Walk up to `.repo/project.list` → repo workspace: started **inside a sub-project** it covers only that sub-project; started at the **workspace root** it covers all sub-projects. No `.repo` → the current git repository. Neither → unavailable (`/workspace-history status` tells you why)
- Storage is fixed **under the project root**: `.agents/state/workspace-history-for-pi/` if `.agents/` exists, otherwise `.pi/agent/state/workspace-history-for-pi/`. Arbitrary `stateDir` overrides are not accepted, so state cannot be redirected outside the project
- The state directory contains its own `.gitignore` (`*`), so the project's own `git status` never sees it

```
<stateDir>/
├── .gitignore                 # *
├── config.json                # written by /workspace-history on|off|lang (project-local)
├── objects/<sha256[0:2]>/<sha256>   # content-addressed: before/after contents, compressed index snapshots
├── sessions/<sessionId>/
│   ├── turns.jsonl            # one TurnRecord per turn
│   ├── restore-journal.json   # present while interrupted; detected on restart, resumed only via recover
│   ├── git-actions-journal.jsonl  # command, pre-check and result of every repository write
│   └── rescue/<time>/<project>/...    # rescue copy taken before git actions (all dirty files + index listing)
└── logs/workspace-history.log # only when settings.log = true
```

Settings (`.pi/settings.json` → `workspaceHistoryForPi`): `enabled`, `gitActions` (default true), `untrackedFiles` (`all`|`normal`), `gitTimeoutMs` (30000), `retainSessions` (3), `maxConcurrency` (8), `log` (false), `language` (`zh`|`en`).
Toggle priority: `config.json` (written by the command) > `settings.json` > default on.

## Language (English / 中文)

- The UI is bilingual; `/workspace-history lang zh|en` (alias `language`) switches **immediately** and persists in the project-local `config.json`
- Language priority: `config.json` (command) > `language` in `.pi/settings.json` > system locale (`LC_ALL` / `LC_MESSAGES` / `LANG`; `zh_*` → Chinese, anything else → English) > default Chinese
- The `/diff` viewer wraps and truncates by terminal display width (CJK / fullwidth = 2 columns)
- The only thing that does not change at runtime is the command **description** shown in `/help`; it is fixed when the extension loads — run `/reload` if needed
- Git commands, file paths and diff contents are not affected by the language

## What is recorded

At the start of a turn (in the background, in parallel with the model; only the first tool call waits for it, usually a few milliseconds): run `git status --porcelain=v1 -z` in every repository in scope and store the contents of the files that were **already dirty**; record HEAD, the index fingerprint and the stash pointer.
At the end of the turn: run `status` again; candidates = start-dirty set ∪ end-dirty set ∪ (`diff --name-only <headBefore> <headAfter>` when HEAD moved); compare content hashes one by one and record only what changed. The **before** of each file comes from: the start snapshot → `headBefore:path` → the index blob (copied into the blob store so it does not depend on the source repo's GC) → absent.
Also recorded per project: `headMoved`, actual `createdCommitShas` and a safe `resetTarget`, `commitsPushed`, `mergesInRange`, `stagingChanged` (with an index snapshot), `inProgressAfter` (MERGE_HEAD etc.), `stashChanged`. Commit summaries show short hashes instead of attributing commits already on another branch to the current turn.
Records are persisted to `turns.jsonl`; the session only gets one `wsfp:turn` anchor entry (id, three entry ids, flags — no path lists).

## Safety boundaries

**Read-only**: against the source repositories the extension only runs `status` (`-c core.optionalLocks=false`, no index refresh), `ls-files -s`, `rev-parse`, `cat-file`, `diff --name-only`, `rev-list`, `merge-base`, `ls-tree` and `diff --no-index`.

**The only write path**: `/undo` → **[4]**; each item is executed after a `ctx.ui.confirm` that shows the **exact command** (`src/git-actions.ts`):

| Item | Trigger | Pre-check (any failure refuses that item only) | Command |
|---|---|---|---|
| Undo commits | commits created this turn | headBefore is an ancestor of headAfter; no merge in the range; headAfter is still HEAD; a second confirmation if pushed | `git reset --soft <headBefore>` |
| Switch back to the branch | HEAD moved this turn | the pre-turn commit still exists; every dirty file belongs to this turn's files or the pre-turn dirty set, otherwise refuse and suggest `git stash` | `git checkout -f <ref\|sha>` |
| Restore the index | the index changed this turn | the current index fingerprint equals the end-of-turn one (you did not stage anything since) | `git update-index -z --index-info` |

Order: full preflight and confirmations → rescue copy → undo commits → switch back → restore turn files and the protected pre-turn dirty set → restore index → verify. Branch tips, HEAD, dirty files and the index fingerprint are checked during planning and execution. Any failure or refusal stops subsequent files, conversation and redo updates, with an explicit warning that some Git actions may already have run. Every executed step is appended to `git-actions-journal.jsonl`. Branch refs created by `repo start` / `checkout -b` are never deleted.

Files that were already dirty before a turn but unchanged by the agent form a separate protected set: ordinary undo does not count them as agent changes, while full Git rollback replays their snapshots after checkout. A later user edit to any protected file refuses the operation before any Git write.

**File restore** (`src/restore.ts`) never writes `.git`: temp file + rename, permission bits, symlinks, `unlink` (never recursive directory deletion); paths must stay inside the project, contain no `.git`, and have no symlink ancestors. Content, type and mode are checked both during preflight and immediately before every operation, including chain consistency. Journals store relative paths only and never resume automatically on restart; `/workspace-history recover` rebinds the current scope, checks every remaining step, and handles a crash between writing a file and updating the journal.

## File map (for review)

```
extensions/index.ts   entry point, wiring only (CONFIG_DIR_NAME from pi's public exports)
src/controller.ts     hooks + commands; before_agent_start starts observation, settled/shutdown await persistence
src/capture.ts        per-turn before/after observation → TurnRecord
src/restore.ts        plan, dirty check, file restore, restore journal
src/git-actions.ts    ★ the only module that writes to the repository (three write commands)
src/git.ts            read-only git wrapper (child_process, Buffer-safe, -z parsing)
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

Tests: `npm test`; type checking: `npm run typecheck` (Node ≥ 22.19; runtime code has no third-party dependencies).
Probe: `node scripts/probe.ts /path/to/workspace`.

## Known limits

- Covers what `git status` sees: modified / new / deleted / renamed / mode change / symlink, including changes made by bash and scripts; **not** build outputs ignored by `.gitignore`
- Agent ran `checkout` / `repo start` / `reset` / `commit` via bash: by default only files are restored and copyable git commands are suggested; only **[4]** reverts git state
- `/tree` navigation never runs git actions (replaying git state across many turns is too complex); it only restores files
- If you changed the same file between turns → `/undo` refuses (dirty check) instead of overwriting your edit
- In a plain git project the state directory is inside the worktree (self-ignored), so `git clean -fdx` deletes it; back up important history
- Non-UTF-8 file names are not guaranteed; pi < 1.2 is unsupported; command descriptions are fixed in the language active at load time
- Automatic Git rollback only runs when commit ownership and a safe resetTarget can be proven; ambiguous histories are refused with manual commands
- Installing alongside `pi-undo-redo` / `pi-workspace-history` produces `/undo:1` `/undo:2` suffixes; remove them first

## Try and install (after review)

```bash
# try without installing (this run only)
pi -e /path/to/@workspace-history-src/extensions/index.ts
# install as a local package (adds to packages in ~/.pi/agent/settings.json)
pi install /path/to/@workspace-history-src
# or straight from GitHub
pi install git:github.com/Tanze520/workspace-history-for-pi
```
