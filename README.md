# workspace-history-for-pi

**English** | [中文](README.zh.md)

This pi extension lets you **look at, undo, and redo the files an agent changed during one turn**: `/diff` shows what changed, `/undo` puts the files back to how they were before the turn, and `/redo` reapplies an undo. It works in plain Git repositories and in Android `repo` workspaces (one root with many projects).

The extension compares before/after snapshots and checks file fingerprints around Pi `write` / `edit` calls. **A tool match does not prove exclusive authorship.** Restore still refuses unexpected content, file types or permissions. Keep a separate backup.

The default configuration is "record and look only, change nothing". To actually undo something you pick a mode yourself (see "Three modes" below).

## Three separate things: files, conversation, Git

An undo can touch one of them or a combination. The table shows the outcome **when the operation succeeds**:

| Undo mode | Files in the worktree | pi conversation | Git (branch, commits, staging area) |
| --- | --- | --- | --- |
| Files only | Back to before the turn | Unchanged; the turn stays | Unchanged |
| Conversation only | Unchanged | Back to before your prompt | Unchanged |
| Files + conversation | Back to before the turn | Back to before your prompt | Unchanged |
| Files + conversation + git state | Back to before the turn | Back to before your prompt | Runs the Git actions listed in the confirmation (see "Git rollback" below) |

None of these work in the default `readonly` mode; `review` mode only has "files only"; "with conversation" and "Git rollback" exist only in `direct` mode.

## Example: the port changed from 8080 to 9090

Suppose you ask the agent to change the port in `server.conf` to `9090`.

- Run `/diff` first: you see `server.conf` go from `8080` to `9090`. Nothing on disk is touched.
- Undo with "Files only": the port is back to `8080`, the turn is still in the conversation, Git is untouched. (In `review` mode there is no menu; you run `--dry-run` first and then `--apply=<digest>`.)
- If, after the agent set `9090`, you edited the file to `7777` yourself: the extension sees that the file no longer matches the `9090` it recorded and **refuses to overwrite your edit**. Nothing is written.
- If the undo includes the conversation: it goes back to before your prompt. A client with an input box gets the original prompt put back into the box, but it is **not sent**.
- After an undo you can `/redo` (in `review` mode, again dry-run first and then apply). Redo replays files only, never Git actions.

## Commands available by default (readonly mode)

| Command | What it does |
| --- | --- |
| `/diff [n]` | Show the n-th most recent record with file changes on the current conversation branch; omit `n` for the latest. It first lists the files with added/removed line counts; a client with a UI can then pick one file to see its patch. In the interactive terminal this is a viewer: ↑↓ or j/k scroll, Space/b page, g/G jump to the start/end, q, Esc or Enter close. Still works when recording is off. |
| `/diff --undo`, `/diff --redo` | Preview the next files-only undo or file replay in its actual direction. Conversation-only redo has no file diff. |
| `/undo --dry-run` | Check only, write nothing: compare each file's current content with the stored history, list every planned create / replace / delete with its before and after state, and print a plan digest (64 hex characters). |
| `/undo`, `/redo` | Undo / redo. The default readonly mode refuses with a hint; review mode takes two steps; direct mode has a menu. See "Three modes" below. |
| `/workspace-history status` | Show: on/off state, mode, untracked-file policy, the repositories actually in scope, the root-file allowlist, the state directory, logical state usage, language, the `/tree` switch, the number of records on the current branch, the last warning, and skipped projects. |
| `/workspace-history settings` | Edit every setting. Recording, mode and language apply immediately. `Tab` switches to advanced options, `↑/↓` selects, `Enter` edits, `r` clears the local override, `Esc` goes back. Run `/reload` after changing advanced settings. |

`/undo`, `/redo` and `/diff` are this extension's commands; there is no `/workspace-history` form of them, and `/workspace-history` keeps only `settings | status | recover`. If another extension or prompt template registers the same name (for example pi-undo-redo's `/undo`), pi suffixes **every** duplicate (`/undo:1`, `/undo:2`) and plain `/undo` stops working for everyone; at startup this extension reports the name it ended up with. The only way to avoid that is to remove or disable the other extension with the same command. **Different command names do not stop both extensions from writing files.**

A few preconditions:

- Pi must trust the project first. Otherwise the extension runs no Git and creates no history; `/workspace-history status` only reports "unavailable" with the reason that the project is untrusted. Trust it, then `/reload`.
- Project defaults are in `workspaceHistoryForPi` in the Git/repo root's `.pi/settings.json`, even when starting below it. The page saves higher-priority overrides to the workspace state directory's `config.json`, **not** the shared settings file. Enter integer bytes or milliseconds, and JSON arrays for paths (e.g. `["kernel","vendor/device"]`). `Ctrl+U` clears input. Confirm changes affecting write access or capture scope. RPC uses dialogs (text input needs client support); print mode only displays settings.
- The extension does not add snapshots to model requests, does not change the system prompt, and registers no model tools.
- The interactive terminal's status bar shows `⟲ wh:N` (N turns with changes on the current conversation branch), `⟲ wh:readonly`, `⟲ wh:off`, or `⟲ wh` (no records yet); `⚠git` is appended when the latest turn involves Git changes.

## Three modes: readonly (default), review, direct

There are two ways to change the mode: the settings page `/workspace-history settings`, whose changes are written to the state directory's `config.json` and apply to the current session immediately; or `mode` in the workspace root's `.pi/settings.json`, which needs `/reload`. The flag written by the page outranks `settings.json`; `default` in the mode menu removes it. The former names `observer` / `restore` / `legacy` are aliases with exactly the same effect.

The recording switch is workspace-wide. Other Pi sessions recheck it before starting, sampling tools and publishing data. Switching off and back on through settings invalidates the old run even if it missed the disabled interval. Stopping recording does not erase previously saved content. Hand-editing configuration does not generate a new recording epoch.

| `mode` | Record history | `/diff`, `--dry-run` | Files-only undo and redo | Conversation undo, `/tree` file sync | Git rollback | `/workspace-history recover` |
| --- | --- | --- | --- | --- | --- | --- |
| `readonly` (default; view only) | yes | yes | no | no | no | no |
| `review` (reviewed writes) | yes | yes | yes, in two confirmed steps | no | no | yes |
| `direct` (direct writes) | yes | yes | yes | `conversationRestore` for conversation; `treeRestore` for navigation | also needs `gitActions: true` | yes |

### readonly: view only, record and look only

The default. Everything besides the commands above is refused with a message saying that readonly mode permits capture, diff and dry-run only. An unfinished restore journal is reported, but not continued. `treeRestore` and `gitActions` have no effect in this mode.

### review: reviewed writes, files only, preview before you write

Run `/workspace-history settings` (pick review in the mode menu), or set this in the workspace root's `.pi/settings.json`:

```json
{
  "workspaceHistoryForPi": {
    "mode": "review"
  }
}
```

Then do it in two steps. Preview first:

```text
/undo --files-only --dry-run
```

The output contains a "Plan digest" line. Once you have read the plan, run it with the digest:

```text
/undo --files-only --apply=<digest>
```

- A wrong digest, or a plan that changed in the meantime, is refused; every check is repeated before anything is written. Omitting `--files-only`, or trying a conversation / Git combination, is refused too.
- `/redo` uses the same two steps: `/redo --files-only --dry-run`, then `/redo --files-only --apply=<digest>`.
- Add `--path=app/core/main.c` or `--project=app/core` to `--files-only` to select one workspace-relative file or project within that turn (no whitespace). Repeat the selection when applying. No match never searches an older turn. Redo replays just the selected subset without a selector.
- For tool-matched files only, run `/undo --files-only --safe-only --dry-run`, inspect the plan, then `/undo --files-only --safe-only --apply=<digest>`. In direct mode, use `/undo --files-only --safe-only` or the matching menu item. An empty selection never searches an older turn. Do not pass `--safe-only` to `/redo`: it replays exactly what was undone.
- With `protectUserChanges` enabled, overwriting **mixed edits** requires special approval. Check `/diff --undo` or `/diff --redo` and the dry-run first, then add `--allow-mixed` to the review apply command (e.g. `/undo --files-only --apply=<digest> --allow-mixed`). It cannot be used in direct mode, in a dry-run, or with `--safe-only`, and does not bypass file conflict checks.
- This mode **intentionally does not support** conversation undo or Git rollback.
- Writes use Journal v3: progress is recorded after each file. On failure the extension tries to put the already-written files back in reverse order, but only while each file still matches this transaction's target exactly. If something else edited a file in between, it stops and keeps a `compensating` journal for you to handle.

### direct: direct writes, the full 0.1.x behavior

```json
{
  "workspaceHistoryForPi": {
    "mode": "direct",
    "untrackedFiles": "all"
  }
}
```

In direct mode `undoDefault` controls bare `/undo`: `ask` (default; menu in TUI, files only elsewhere), `files`, `conversation` or `both`. `fileRestore: false` blocks file writes, Git rollback, `/tree` file sync and recover. For conversation only, use `mode: "direct"`, `undoDefault: "conversation"`, `conversationRestore: true`, `fileRestore: false` and `treeRestore: false`. Bare `/redo` follows the original mode without replaying Git. Incompatible flags are rejected; `--apply` is review only.

Stale sessions with changed write permissions or project selection refuse writes until `/reload`. Both TUI and RPC require confirmation for direct mode, including when clearing a local override would activate it. If the inherited mode changes while the menu is open, reopen settings and choose again. Direct restores use forward-only Journal v2.

## When can I undo the conversation? (direct mode only)

`/tree` is pi's native navigator. `treeRestore` controls file sync on navigation. `conversationRestore` independently controls conversation undo; when omitted it inherits `treeRestore` for backward compatibility.

Conversation options appear only when all of these hold:

1. `mode: "direct"`;
2. `conversationRestore` resolves to `true`. Keep this extension as the only restore owner and disable competing extensions such as `pi-undo-redo`;
3. The conversation sits exactly at the end of that turn — no new prompt and no manual branch navigation since.

The extension also checks for known conflicting extensions (such as pi-undo-redo) and refuses if it finds one. Not finding one does not mean no other extension writes files. Also, a turn started by an extension API custom message can only restore files, not the conversation.

- To choose explicitly, use `/undo --files-only`, `/undo --conv-only`, or `/undo --with-conversation`.
- Example of `/tree` sync: two turns set the port to `9090` and then `9999`. Use `/tree` to go back to the end of the first turn. The interactive terminal asks: files + conversation, or conversation only? Pick "Files + conversation" and, if the check passes, the port is `9090` again; if there is a conflict, you can only continue with the conversation or cancel. Non-interactive clients (RPC, print) get no menu: when the check passes, files are restored automatically; on a conflict, file restoration is skipped with a warning. `/tree` sync **performs no Git action** and does not switch branches.
- If navigation is cancelled, nothing is written. If the conversation has already moved and the file restore then fails, the extension reports the failure; conversation and files may be out of step.
- A new prompt, independent conversation navigation or completed `recover` invalidates redo. Moving the conversation alone does not reset which paths were undone. On restart the session's last file operation takes precedence over a historical node. Switching back to a different Git branch does not queue files for replay on that branch.

## Git rollback: return to `main`, keep `feature/x` and its commit (direct mode only)

Say you started on `main` at commit **A**. The agent created and switched to `feature/x`, changed five files, and made commit **B**.

**Choose "Files + conversation" only:** the extension does not switch branches. The files return to their previous contents while Git stays on `feature/x` at B, so `git status` shows uncommitted changes. The extension lists commands you can run by hand (such as `git checkout main`, `git reset --soft <A>`); these are hints only.

**Choose "Files + conversation + git state":** if the turn touched **one** Git repository and a normal checkout can restore it, then:

- The confirmation shows the exact `git checkout` command it will run (with the `--no-overwrite-ignore --no-guess --no-recurse-submodules` safety flags) and says that `feature/x` and its commit B are kept. After you confirm, you are back on `main` at **A**; the checkout restores the files and the index (staging area).
- `feature/x` still points at **B**. **The branch and the commit are not removed.** This action is not added to `/redo`, and old redo entries are cleared so B's files cannot be replayed onto `main`. To continue work on B, switch back to `feature/x` yourself.
- It refuses, never forcing a checkout, if: `main` has advanced to **C**; `feature/x` no longer points at **B**; the worktree or index has any change at execution time (including untracked files); or the state changed again after confirmation.
- If the conversation has already moved and Git then fails, the extension tells you that only part of the undo succeeded.

This example only switches branches. Git rollback can do other things, so **read the confirmation before proceeding**. Git rollback is the only part of this extension that modifies a Git repository, and it only ever runs the three commands below; it never runs `checkout -f`, `reset --hard`, `git stash` or `git clean`, and it disables Git hooks while running. "Switch back to branch" and "Undo commit" both require `git status` to be completely clean at execution time (not even untracked files), so if the agent's changes were not all committed, Git rollback is refused and only the file undo remains.

| Action | Actual command | When | Result |
| --- | --- | --- | --- |
| Switch back to branch | `git checkout --no-overwrite-ignore --no-guess --no-recurse-submodules <branch> --` | HEAD moved to another branch this turn. If HEAD was already detached, it switches back to the pre-turn commit in detached mode; if the pre-turn branch no longer exists or has moved, it refuses | Back on the pre-turn branch; files and index restored by the checkout; the branch and commits created this turn are kept |
| Undo commit | `git reset --soft <pre-turn commit>` | The agent committed new commits on the same branch and the range has no merge commits | The branch pointer moves back to the pre-turn commit; files and index are left alone, then restored by the extension from its record. A second confirmation is required if the commits may be pushed or HEAD is detached |
| Restore index | `git update-index -z --index-info` | The index changed this turn, and HEAD also moved or the turn had no file changes | The index returns to the pre-turn snapshot; it is built and verified in a private `index.lock` first, then swapped in |

To enable it:

1. In the trusted workspace root's `.pi/settings.json`, set `mode` to `"direct"` and both `treeRestore` and `gitActions` to `true` under `workspaceHistoryForPi`. Keep only one extension in charge of restoring files.
2. The menu offers the option only when the turn recorded a branch / commit / index change and the conversation position can be checked. **Seeing the option does not guarantee it can run**: the actual state is re-checked before and after confirmation.
3. Outside the interactive terminal, pass `/undo --git` explicitly and use a client that can show a confirmation (RPC or interactive terminal; print mode cannot).

## Where you start pi decides what is recorded

- **Plain Git repository:** when neither the current directory nor any parent has `.repo/`, the current Git worktree is recorded.
- **Android `repo` workspace:** the directory that contains `.repo/` is the workspace root.
  - Started from the root: every project listed in `.repo/project.list` is recorded (lines starting with `#` and blank lines are ignored).
  - Started inside a listed project: only that project is recorded; for nested projects the innermost one wins. If you start somewhere under the root that is not inside any listed project, all projects are recorded, same as from the root.
  - Restrict the scope with `projects`, an array of exact manifest names such as `["kernel","vendor/device"]`. `[]` (default) retains the startup scope. This never expands scope; other projects are not protected. Verified nested projects are not captured twice by their parent.
  - If the list cannot be read, changed after startup, or a listed project is not a usable Git worktree: the extension **does not** record or restore with a reduced scope. It reports the reason and stops (no recording, no restoration). Check `/workspace-history status`, fix the issue, then `/reload`.
- **Loose files in the `repo` root:** files under the root that belong to no project (for example `build-all.sh`) are not recorded by default. To record one, name it in the trusted workspace root's `.pi/settings.json`:

```json
{
  "workspaceHistoryForPi": {
    "rootFiles": ["build-all.sh"]
  }
}
```

Rules:

- Applies only in a `repo` workspace and only when pi starts at the root; otherwise it is silently ignored.
- Use exact file paths relative to the root (subdirectories are fine, e.g. `scripts/env.sh`). Not directories or globs; nothing containing `.git`, `.repo` or a state directory (`.agents/state`, `.pi/agent/state`); nothing outside the workspace; nothing overlapping any project, including skipped ones; and nothing inside a nested Git worktree. An invalid name makes the extension fail to initialize, and `/workspace-history status` shows the reason.
- The file may not exist yet: if the agent creates it, that is recorded, and undo deletes it.
- No Git commands are run for these files. `/diff`, the undo menu, dry-run and the patch title all show them by their path relative to the workspace root (for example `envsetup.sh`, `scripts/env.sh`) with no prefix; files inside projects carry their `project/` prefix.
- Once a name is removed from the allowlist, old records can no longer restore it.

## What is recorded and what is not

A turn runs from your prompt until the agent settles. Pure Q&A supports `/undo --conv-only`. Capture failures, missing history and detected changes outside coverage block file undo across that turn, including after restart. For a partial record, review its digest or use direct mode to explicitly select a path, project or tool-matched subset, or confirm interactively. No automatic `/tree` file sync or Git rollback crosses a partial record.

Recorded:

- Tracked files: modification, creation, deletion, permission-bit changes, renames; symlinks (their target is recorded); binary files (content is stored, `/diff` just says "binary").
- Git state: whether HEAD moved, which commits were created this turn (and whether they may be pushed), whether the index changed, whether the stash changed, and any merge / rebase in progress.
- `untrackedFiles`: `no` (default) compares non-ignored untracked names and metadata without reading those payloads. `agent` additionally stores explicit Pi `write` / `edit` targets using their first tool preimage. Metadata changes on excluded paths signal incomplete coverage and block undo across the gap. Metadata cannot prove byte equality. Select `normal` or `all` to restore untracked files changed by shell commands.
- **Tool-matched** requires continuity and agreement with the requested `write` bytes or predicted `edit` result. Prediction uses only unique, exact, non-overlapping replacements in memory, preserving a UTF-8 BOM and uniform LF or CRLF. Divergent output, overlapping calls and broken continuity are **Mixed edits**. Fuzzy matches, mixed line endings, over-budget predictions and legacy `edit` records without proof are **Unknown origin**. Old history remains viewable.
- Enable `protectUserChanges` (off by default) in Local settings and `/reload`. Direct mode and `/tree` then block mixed edits and require confirmation for unknown origins (no UI: refuse). Review additionally requires `--allow-mixed` for mixed edits. Fingerprints verify results, not authorship, and do not lock the file.

Not recorded:

- Git-ignored untracked files. A staged deletion does not authorize reading a same-name replacement on disk. Ambiguous coverage stops capture. A path still tracked in the index stays tracked even if it matches an ignore pattern.
- Untracked files under the default policy. So undo does **not** delete an untracked file the agent created, but its creation cannot be undone through this extension either.

These situations leave the turn with **no record at all** — the extension prefers no record over a wrong one:

- Any limit in the table below is exceeded, or a Git command times out.
- A file that must be read cannot be read (permissions, I/O error). "Unreadable" is never treated as "did not exist".
- Something it cannot handle shows up: an index with unmerged (conflicted) entries, hardlinks, a changed submodule, a directory or special file among the changed paths, skip-worktree / assume-unchanged / intent-to-add flags in the index, or a symlink among a path's ancestors.
- With `untrackedFiles: "no"`, an untracked file that existed before the turn is `git add`ed during it: the extension cannot prove it was absent before, so the whole turn is dropped.

A stale `REBASE_HEAD` on its own produces no record. If a turn has file changes and also carries one, files can still be undone, but Git rollback for that repository is refused.

## Cost and limits

The agent's **first tool call** waits for the before-snapshot to finish (the first model request does not). At the end of the turn the extension also inspects the affected files and Git indexes; even a clean repository takes time to inspect, so **one `git status` timing is not the cost of a whole turn**. To measure, run `node scripts/probe.ts <dir>`. Tool fingerprint reads and untracked names count against capture budgets. Intermediate fingerprints are compared in memory. Exceeding a limit fails capture rather than reporting an empty turn.

| Setting (under `workspaceHistoryForPi`) | Default | Maximum | What it limits |
| --- | ---: | ---: | --- |
| `maxFileBytes` | 16 MiB | 128 MiB | Size of a single file (including old content fetched from Git objects) |
| `maxTurnBytes` | 64 MiB | 512 MiB | Total bytes read and retained per turn (before + after combined) |
| `maxPathsPerTurn` | 4096 | 100000 | Number of paths involved in a turn |
| `turnTimeoutMs` | 60000 ms | 300000 ms | Combined time of the before and after observation; not the agent's working time |
| `gitTimeoutMs` | 30000 ms | 300000 ms | Timeout of a single Git command |
| `maxGitOutputBytes` | 16 MiB | 64 MiB | Combined stdout + stderr of a single Git command |
| `maxConcurrency` | 8 | 16 | Parallel capture and Git commands |
| `maxStoreBytes` | 512 MiB | 32 GiB | Total snapshot objects shared by all sessions |
| `maxStateBytes` | 512 MiB | 32 GiB | Logical content of the whole state directory: configuration, logs, journals, rescue copies, atomic-replacement headroom |
| `retainSessions` | 3 | — | How many session directories to keep (including the current one); a session in use is never removed |

Upper bounds are clamped in `.pi/settings.json`; the editor rejects out-of-range values. `log: true` writes `logs/workspace-history.log` in the state directory (up to 1 MiB).

`/diff` previews have their own limits: 1 MiB across both versions of one file, up to 256 paths in the list, and up to 256 KiB / 4000 lines of patch output; anything beyond is marked "truncated" or "more files omitted". **A shortened preview does not mean a snapshot is missing.**

## Where history lives, and quotas

- The state directory is under the **workspace root**, not in pi's global configuration directory. On first use, an existing `.agents/` selects `.agents/state/workspace-history-for-pi/`; otherwise the extension uses `.pi/agent/state/workspace-history-for-pi/`. An existing state directory is reused. If both exist, the extension refuses to pick one for you: initialization fails with a message, and you resolve it by hand.
- History is stored per pi session: `sessions/<session id>/turns.jsonl` holds the records, `sessions/<session id>/git-actions-journal.jsonl` the Git action log, and file contents live in `objects/` (deduplicated by SHA-256, shared by all sessions). After `/new` the new session does not see the old session's records; `/resume` of an old session does. Closed old sessions are kept according to `retainSessions`; the rest is cleaned up at the next start. Independent navigation stores the retired redo marker's digest in the session's `redo-retired` file without modifying the conversation tree.
- The state directory contains your uncommitted file contents: **do not share or commit it**. Directories are mode 0700, files 0600, and it carries its own `.gitignore` containing `*`; but a cleanup that removes Git-ignored files removes it too.
- Use a writable local filesystem with Node's SQLite file locking. Publishing a restore journal requires hard links in the state directory; creating a restored file also requires them in its destination directory. If unsupported, the operation fails rather than using a clobbering rename. The extension checks paths and link structure rather than requiring particular owners or modes, tightening store permissions where possible. Do not let untrusted users write the state directory or its ancestors.
- Quotas: history and action logs have their own limits (128 MiB for both logs combined; `turns.jsonl` 16 MiB per session, `git-actions-journal.jsonl` 4 MiB per session) and do not count toward `maxStoreBytes`. They do count toward `maxStateBytes`, except for a fixed 1 KiB accounting allowance and filesystem block / inode overhead. Failed writes may over-count until an offline `gc` reconciles usage. Physical free space is checked separately. Admitted journal progress and lease-close management writes may temporarily exceed the logical quota so they can finish safely; ordinary writes afterwards are refused.
- Display language priority: `config.json` written by the settings page > `language` in `settings.json` > system locale > default **English**. There are three languages: Simplified Chinese (`zh`), Traditional Chinese (`zh-Hant`) and English (`en`). When the locale (`LC_ALL` / `LC_MESSAGES` / `LANG`) starts with `zh`, `zh_TW` / `zh_HK` / `zh-MO` / `zh-Hant` select Traditional Chinese and any other `zh*` Simplified Chinese; anything else selects English. Locale spellings such as `zh-TW` or `zh_HK` are normalized wherever `language` is configured. Each `Enter` on the language row of the settings page cycles Simplified → Traditional → English. The `enabled` flag written by the page likewise overrides `enabled` in `settings.json`.
- Mode priority: `config.json` written by the settings page > `mode` in `settings.json` > the default `readonly`. The page shows where each value comes from; `default` in the mode menu removes the flag written by the page.

## A restore is not all-or-nothing

The extension runs the full check first, then replaces files one at a time and records progress after each. So:

- If the disk fills while writing the third file, the first two may already be restored; in `review` mode the compensation itself can fail too.
- Locks coordinate cooperating pi processes, not your editor's save. If you cannot risk overwriting a concurrent save, stick to `/diff`, or restore in a separate worktree.
- The optional "isolated worktree backend" is still a design document; see `docs/worktree-backend.md`.
- The initial restore journal is staged and verified before publication and cannot replace another transaction. Interrupted file creation only cleans up temporary links proven to belong to that operation. Preserve the evidence for manual inspection if an older journal is corrupt, a name or identity changed, or extra links exist.

| File you see | What it is | What to do |
| --- | --- | --- |
| `sessions/<session id>/restore-journal.json` | File-restore progress. v2 can only continue forward; v3 has an `apply` (still changing) and a `compensating` (changing back) phase. | Inspect the worktree, then run `/workspace-history recover` **in the original session**; it finishes the interrupted step: the `apply` phase keeps changing, the `compensating` phase keeps changing back. While another session has an unfinished restore, new restores in the same workspace are refused. Any explicitly completed recovery clears the redo entries instead of guessing the original undo / redo intent. `recover` is unavailable in readonly mode. |
| `git-intent.json` (at the state directory root) | A Git rollback may be partial. While it exists it blocks all file and Git writes, `recover`, session cleanup, and even extension initialization. | Keep it and manually check refs, the index and files. `recover` neither clears nor replays it. |

**Upgrading:** Close old sessions and back up the state directory first. This version uses a session lease (`lease.json` + `lease.lock`) to mark which sessions still use the history; do not let an older version without this protection write to the same state directory at the same time. Old records without a verified link to their turn are for `/diff` only, not undo or redo, even in files-only mode. Do not downgrade to a version that cannot validate `pendingLink` while a restore is pending. Offline GC can reclaim verified unpublished journal stages. Temporary worktree files without a valid proof are not automatically deleted.

**Offline maintenance:** Close all pi sessions, then run `node scripts/maintenance.ts` from the extension checkout with one of the arguments below. `ROOT` is the workspace's absolute path; the state directory must already exist. Do not delete journals or leases just to clear an error.

| Arguments | Purpose |
| --- | --- |
| `gc ROOT` | Reclaim objects no record references. Refused when a session may be live, or the state is ambiguous or corrupt. |
| `inspect-tail ROOT SESSION_ID` | Check whether the end of `turns.jsonl` is damaged; prints the number of valid records and the digest of the whole file, never prompts or file contents. |
| `repair-tail ROOT SESSION_ID DIGEST` | Repair the damaged tail only if the digest matches; the original is saved first as `turns-damaged-*.bak`. Refused while a restore journal or Git intent is pending. |
| `release-crashed-lease ROOT SESSION_ID` | After confirming the old process exited, mark its leftover lease closed; it cannot steal a lock held by a live process. |
| `resume-prune ROOT` | Finish an interrupted session cleanup. |

## Try it without installing

Requires Git and Node ≥ 22.19. The real-host verification uses pi 1.8.0; that is not a test result for other pi versions. Use a disposable repository and a temporary pi configuration so nothing touches your daily setup:

```sh
cd /path/to/disposable-workspace
trial_agent_dir=$(mktemp -d)
PI_CODING_AGENT_DIR="$trial_agent_dir" pi --no-extensions -e /absolute/path/to/workspace-history-for-pi/extensions/index.ts
```

Trust only the project you intend to try. After reviewing and testing it, install it from a checkout with `pi install /absolute/path/to/workspace-history-for-pi`, or from GitHub with `pi install git:github.com/Tanze520/workspace-history-for-pi`.

## Development and verification

From the extension checkout:

```sh
npm install
npm test
npm run typecheck
PI_TEST_HOST_ROOT=/path/to/pi-coding-agent npm run verify:release
node scripts/probe.ts /path/to/workspace
```

`npm test` and `verify:release` look for an installed pi 1.8 package automatically (through the peer dependency, or the `pi` on `PATH`); set `PI_TEST_HOST_ROOT` when it cannot be found. `verify:release` is the POSIX release gate: with the real pi 1.8 SDK it checks conversation positions and file contents, rendering at real terminal widths, exclusion between two processes, and recovery from injected disk errors in temporary directories. Type-check failures, any skipped test, or a missing critical check all fail the gate. Do not rehearse failure recovery in your daily repository.
