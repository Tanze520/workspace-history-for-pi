# workspace-history-for-pi

**English** | [中文](README.zh.md)

Record the file differences **observed** around a pi agent run in a Git or Android repo workspace. This is not a backup or a record of which process wrote a file.

## Safe defaults

Pi must trust the project first. Otherwise the extension does not run Git or initialize state.

- `/workspace-history status` shows the scope, root-file allowlist, state directory, tree policy and last warning. `/diff [n]` previews recorded changes. `/undo` defaults to **files only** outside the TUI; `/redo` requires the matching branch origin and never replays Git actions. Namespaced `/workspace-history undo|redo|diff` commands avoid ambiguous slash names.
- **Native tree navigation does not restore files by default.** Set `treeRestore: true` only in trusted settings and only if you know that this is the sole workspace-restoring extension. Command discovery can detect some competitors, not every tree handler. An extension cannot prevent other extensions writing files. Do not run two workspace history plugins together.
- A non-TUI caller requests navigation explicitly with `/undo --with-conversation` or `--conv-only`; `--files-only` never navigates. The TUI offers only eligible modes. Conversation operations bind the actual triggering entry after it is appended and verify the branch destination before file changes. This extension writes no files when a navigation is cancelled. If navigation succeeds but the files subsequently conflict, the result is partial, not a successful combined undo.
- `gitActions` is a separate, **default-off** policy. Git rollback requires a verified single-writer turn and interactive confirmation (also `--git` when invoked outside the TUI). A client without a UI cannot authorize it. Ref, index and working-tree changes are not one transaction; automatic Git recovery requires a provable clean worktree, never forces checkout, and does not rely on rescue files to authorize overwriting edits. Do not blindly replay an interrupted Git operation.
- `/workspace-history recover` explicitly **continues** the current session's interrupted file journal, never rolls back Git. Another session's unresolved file journal blocks new restores in the same workspace. New input or independent branch navigation invalidates redo.
- `/workspace-history on|off` and `lang zh|en` persist project-local preferences. Turning capture off in this session does not cancel another pi process. Disabling Git rollback alone **does not disable file restores**.

## Scope and root files

With a `.repo/project.list`, run inside a listed project to select its deepest matching repository; from the root, operate on the valid listed projects. Without the manifest, use the enclosing Git worktree. The whole repo root is **not** automatically protected. In a trusted workspace, a file such as noddy’s root build script can be explicitly included in `.pi/settings.json`:

```json
{
  "workspaceHistoryForPi": {
    "rootFiles": ["build_f136.sh"],
    "treeRestore": false,
    "gitActions": false
  }
}
```

The root allowlist is a separate files-only snapshot and is active **only when pi is launched at the repo root**, not from a child project. Use exact relative filenames, not globs or directories. Metadata, state paths, unsafe ancestors and overlaps with listed projects are not eligible. An old journal must not enlarge the current allowlist. Git-ignored files in sub-projects are outside ordinary capture. If a listed project is unavailable or the manifest changes, capture and restore fail closed rather than writing only part of the recorded scope; check `status` and reload once the scope is valid. Concurrent changes during a capture cannot be attributed to a particular writer: use separate worktrees when provenance matters.

## Limits and data

Trusted workspace settings include `enabled`, `language`, `log`, `untrackedFiles`, `maxConcurrency` (default 8, maximum 16), `gitTimeoutMs` (30000 per Git process), `retainSessions` (3) and these budgets:

| Setting | Default |
|---|---:|
| `maxFileBytes` | 16 MiB |
| `maxTurnBytes` / `maxPathsPerTurn` | 64 MiB / 4096 |
| `turnTimeoutMs` | 60000 ms of combined before/after observation, excluding the agent run |
| `maxGitOutputBytes` | 16 MiB of stdout and stderr combined per Git subprocess |
| `maxStoreBytes` | 512 MiB (snapshot storage, not a filesystem quota) |

The first tool may wait for the before snapshot; settlement also reads candidates, indexes and objects. Tracked paths also receive metadata/attribute checks for permissions and content transformations, so a clean, large index is not free. A parallel status timing is not a full-turn benchmark. An over-budget, unreadable or missing object prevents publication of a complete turn; it is not treated as an absent file. A stale `REBASE_HEAD` alone does not represent an undoable file change. The diff preview has separate limits: up to 1 MiB across both versions of one file, up to 256 paths for the summary, and at most 256 KiB / 4000 lines of patch output. A truncated preview does not mean that recorded files are missing.

State lives under `.agents/state/workspace-history-for-pi/` or `.pi/agent/state/workspace-history-for-pi/`. An existing state directory is reused even if `.agents/` appears later; if both state directories exist, the extension refuses to choose one. For a new workspace, an existing `.agents/` selects the first location. Objects, history and recovery journals may contain private uncommitted data. Keep them private and back up important history separately; an aggressive worktree clean can remove ignored state. File restoration verifies expected state and records progress. It is not an atomic multi-file transaction and a cooperative lock cannot block your editor.

Use a local filesystem supporting Node's built-in SQLite file locks. Unsafe group/world-writable state ancestors on POSIX are refused, not silently chmodded. `maxStoreBytes` limits the shared object pool; history/action logs have separate limits. Legacy rescue copies and filesystem overhead are not covered by that number.

**Offline maintenance:** stop all sessions and run `node scripts/maintenance.ts gc /absolute/workspace/root` to reclaim unreachable objects. Active, ambiguous or corrupt state is a reason to refuse collection. To inspect a truncated history without printing prompts or file contents, run `node scripts/maintenance.ts inspect-tail ROOT SESSION_ID`. Only use `repair-tail ROOT SESSION_ID DIGEST` after review; it requires the matching digest and saves the original first. After confirming a previous process has exited, `release-crashed-lease ROOT SESSION_ID` reconciles its abandoned lease (never steals a live kernel lock); `resume-prune ROOT` reconciles an interrupted cleanup. Never delete leases or journals just to make an error disappear.

## Upgrading

Close old pi sessions and back up their state before upgrading. Do not mix an older writer that does not take a lease with this version. Old records without a verified turn anchor are for `/diff`, not automatic undo or redo, even in files-only mode.

An unfinished `restore-journal.json` belongs to its original session. Reopen that session and use `/workspace-history recover` only after checking the worktree. A separate workspace-wide `git-intent.json` identifies a potentially partial Git rollback and can block further writes, cleanup and startup. Preserve it and inspect the actual refs, index, and files before resolving it manually; `recover` does not clear or replay Git intent.

## Trial and installation

Requires Git and Node ≥ 22.19. The real-host gate is verified against pi 1.8.0; do not assume the same result on untested pi versions. Try in a disposable workspace without changing your usual pi configuration:

```sh
cd /path/to/disposable-workspace
trial_agent_dir=$(mktemp -d)
PI_CODING_AGENT_DIR="$trial_agent_dir" pi --no-extensions -e /absolute/path/to/workspace-history-for-pi/extensions/index.ts
```

Trust only the disposable project you intend to test. After a successful trial, install from the checkout with `pi install /absolute/path/to/workspace-history-for-pi`, or from GitHub with `pi install git:github.com/Tanze520/workspace-history-for-pi`. Keep only one workspace-restoring extension enabled.

## Validation

From the extension checkout, install the development dependencies before the type check and release gate:

```sh
npm install
npm test
npm run typecheck
PI_TEST_HOST_ROOT=/path/to/pi-coding-agent npm run verify:release
node scripts/probe.ts /path/to/workspace
```

The POSIX reference gate `verify:release` fails on a type-check error, any skipped test or a missing critical acceptance case. For release verification use the real pi 1.8.0 SDK (`PI_TEST_HOST_ROOT` can point at the installed package), actual branch IDs and file bytes, terminal width checks, two independent processes, and controlled failures in temporary directories. A skipped real-host gate is not a pass.
