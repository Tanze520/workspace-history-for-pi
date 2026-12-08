# Optional isolated-worktree backend

This document defines the design gate for a future isolated execution backend. **No runtime worktree backend is enabled by the current release.** The existing readonly mode (formerly observer), dry-run, apply digest and Journal v3 behavior remain the supported path.

## Goal

Run the agent and all restoration writes in a separate worktree so a failed or partial operation cannot directly replace files, refs or the index in the user's original workspace. A separate worktree is an isolation boundary, not a backup and not a multi-file transaction.

## Non-goals

- No automatic rollback of arbitrary Git operations.
- No claim that changes came from the agent rather than another process.
- No implicit copying of secrets, ignored files or untracked files.
- No atomic conversation + files + Git guarantee.

## Required invariants

1. The original workspace root is read-only to the backend except for an explicit, separately reviewed export/apply operation.
2. Every execution root is resolved with `realpath` and bound to a distinct scope, state directory and lock namespace. A persisted original absolute path never authorizes a write.
3. Plain Git repositories use a dedicated worktree with an expected HEAD and index identity. Existing dirty state is never imported implicitly.
4. Android `repo` workspaces require a complete mapping for every entry in `.repo/project.list`; a missing, nested or changed project fails the entire setup rather than silently reducing scope.
5. Repo-root allowlisted files and untracked seed files require explicit path-by-path copies. Their source content is hashed before and after copying, and later deletion of a source file is reported as a conflict.
6. Git metadata, state directories, ignored files, hardlinks and special files are never used as implicit seed content.
7. The same capture budget, coverage policy, total logical state quota and physical free-space checks apply to the isolated backend.
8. `/diff` and dry-run can compare two scopes without changing either one. Export contains a complete manifest and digest, not just a truncated patch preview.

## Conversation and Git policy

The safe `review` mode (formerly `restore`) currently supports files-only undo/redo with an apply digest. Conversation and Git compound writes remain confined to the `direct` mode (formerly `legacy`). A future conversation composition must compensate files if navigation fails, and must report any compensation failure without deleting its journal.

The isolated backend must not enable `gitActions` or `treeRestore` by implication. Both remain disabled by default. Switching the agent's worktree must not switch the user's original branch, move its refs or replace its index.

## Implementation gate

A runtime implementation requires separate review and incremental diffs for:

- `src/workspace.ts`: backend-specific scope resolution and manifest identity.
- `src/capture.ts`: explicit source-to-execution seed policy and coverage records.
- `src/restore.ts`: cross-scope read-only comparison, with no direct cross-scope rename.
- `src/controller.ts`: explicit backend selection and export/apply authorization.
- `src/store.ts` and `src/store-lock.ts`: independent state/lock ownership for each execution root.
- Real Pi host tests for plain Git and Android `repo`, plus failure injection before and after every export boundary.

Until those checks exist, use a manually created disposable worktree and the existing readonly-mode and dry-run commands instead of an automatic backend.
