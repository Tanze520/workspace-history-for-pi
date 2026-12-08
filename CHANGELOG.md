# Changelog

## 0.2.0

### Breaking safety defaults

- New installations default to `mode: "observer"`, `untrackedFiles: "no"` and `shortCommands: false`.
- Only `/workspace-history ...` is registered by default. Existing users who intentionally need the old behavior must review and explicitly set:

  ```json
  {
    "workspaceHistoryForPi": {
      "mode": "legacy",
      "untrackedFiles": "all",
      "shortCommands": true
    }
  }
  ```

- Observer mode continues capture, diff, status and dry-run, but blocks restore, redo, recover, tree restoration and Git writes.
- `restore` mode currently supports files-only undo/redo. Run `--dry-run`, then pass the resulting digest with `--apply=<digest>`. Every execution repeats the complete preflight.

### Added

- Full file restore manifests with operation-specific before/after hashes and plan digests.
- Per-turn untracked-file coverage policy and fail-closed handling when an excluded pre-existing file later enters the Git index.
- `maxStateBytes` logical accounting for state objects, configuration, logs, journals, rescue data and replacement headroom. Admitted journal/lease management writes may temporarily exceed the logical quota so recovery can finish; later ordinary writes are refused.
- Journal v3 for files-only restore mode, including pinned rescue references and reverse-order failure compensation with exact target-state checks.
- Real Pi 1.8 host coverage for legacy behavior and the observer-to-restore dry-run/apply/redo flow.
- `docs/worktree-backend.md` defining the design gate for a future isolated backend. No automatic worktree backend is enabled in this release.

### Recovery and compatibility

- v2 journals retain their existing continue-only recovery path. v3 journals support apply and compensating phases.
- Any explicitly completed recovery invalidates redo entries rather than reconstructing uncertain undo/redo intent.
- Revoking `mode`, `treeRestore` or `gitActions` in project settings blocks further writes from an already-running session until reload.
- Multi-file restoration and compensation remain non-atomic. External backups are still required.
