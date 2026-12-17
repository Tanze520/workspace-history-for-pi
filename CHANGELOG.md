# Changelog

**English** | [中文](CHANGELOG.zh.md) · [User guide](README.md) · [Migration notes](#migration-notes)

## Unreleased

`package.json` still declares `0.2.0`. The changes below describe the development branch since the [0.2.0 baseline](#020), not a newly numbered release. No next version or release date has been assigned.

### Breaking changes

- Scripts and key bindings that call `/workspace-history undo`, `/workspace-history redo` or `/workspace-history diff` must switch to the standalone commands. Check for command name collisions after upgrading.
- The settings page replaces the old recording and language commands. Non-interactive clients cannot use the old commands to change settings.
- File undo no longer silently skips to an earlier turn after an interruption, Q&A or prior file undo. Confirm the numbered target interactively, even in `review`. Non-interactive cross-turn writes are blocked; previews remain available.
- Refuse restores overlapping known active peer edits. Close older sessions before upgrading; do not mix versions without activity tracking.
- Overlapping peer paths are no longer ordinary restore targets. Earlier records cannot retroactively prove authorship and need confirmation for direct writes. Keep the workspace activity ledger and avoid mixed-version writers.

### Added

- `/workspace-history settings` edits all 23 settings with local overrides, validation and confirmation. Recording, mode and language take effect immediately; advanced settings require `/reload`.
- In-memory session modes and a persistent workspace default. Revision checks prevent inherited writes from silently resuming after a mode cycle.
- Added `/workspace-history check`, post-navigation file verification, actual baseline warnings and cross-session tool activity safeguards.
- Added bounded peer-write evidence, separate source counts and concurrent multi-process Pi SDK regression tests.
- Traditional Chinese (`zh-Hant`) joins Simplified Chinese (`zh`) and English (`en`). The settings page cycles through those languages in the order Simplified → Traditional → English.
- `fileRestore`, `conversationRestore` and `undoDefault` separate file permission, conversation navigation and the default action of `/undo`. Pure Q&A can be undone as conversation only.
- `projects` narrows the Android `repo` scope. `/undo --files-only` accepts `--path` or `--project` for one turn. Redo replays only the selected subset.
- `untrackedFiles: "agent"` also captures eligible untracked targets of Pi `write` and `edit`. Other untracked content is not implicitly saved under this policy.
- `/diff --undo` and `/diff --redo` show the next file changes in the actual direction. Diffs include permission changes. Diffs and previews label file origins as tool-matched, mixed or unknown.
- `--safe-only` selects tool-matched files. With `protectUserChanges` enabled, direct restores block mixed edits and ask about unknown origins. Reviewed writes need `--allow-mixed` to overwrite mixed edits.

### Changed

- The canonical modes are `readonly`, `review` and `direct`. The default remains read-only. Status shows the effective mode and its localized label.
- Without an explicit language setting, this extension checks `LC_ALL`, `LC_MESSAGES`, then `LANG`. Chinese locales with Hant, TW, HK or MO select Traditional Chinese; other Chinese locales select Simplified Chinese. English is the fallback.
- The store no longer requires a particular owner or permission mask for admission. Structural checks and OS access restrictions still apply. Private directories and files are created with modes `0700` and `0600`; existing store permissions may be tightened where permitted.
- Root loose files use workspace-relative names without a `[root]` prefix in menus, previews and patch titles.
- File-only undo state is tracked separately from redo eligibility. File-only operations record their history before clearing the journal. A failed or incomplete capture can block undo across the affected turn.

### Fixed

- Record interruption separately from capture coverage. Revalidate the conversation tip after approval and reject stale cross-turn review digests.

- Check the expected result of each supported Pi `edit` before classifying it as tool-matched. Unverifiable results, including older edit matches without this evidence, are unknown.
- Do not save ignored or otherwise excluded replacements at paths reported as staged deletions.
- Detect changes to excluded untracked files at the same path using metadata, as well as additions, removals and renames inside existing directories. Flag gaps rather than undoing an earlier turn by mistake.
- Require confirmation when clearing a mode override would activate `direct`, and recheck the inherited mode before saving.
- Preserve which files have been undone across independent `/tree` navigation and session reloads without reviving stale redo entries.
- Recheck recording permission across sessions. Switching off and back on in settings invalidates in-flight captures, including those in another process.
- Do not undo another session’s files when it finishes first. Pure questions and read-only turns no longer import external changes as their own.
- Keep temporary mode changes and interactive waits outside the restore lock. Revalidate authority and plans at execution. Defer busy startup pruning instead of failing session initialization.
- Recover verified temporary links left by interrupted file creation. Unrelated hard links and changed file identities still block recovery.
- Stage, sync and verify the first restore journal before publishing without overwriting an existing transaction. A short write no longer publishes a truncated journal.
- Verify Git checkout targets before rollback.
- Reject incompatible redo arguments instead of replaying a different operation.
- Avoid capturing a manifest-listed nested Git project twice through its parent.

### Removed

- The `shortCommands` setting and the long forms of undo, redo and diff. The extension always registers `/undo`, `/redo` and `/diff`.
- The `on`, `off`, `lang` and `language` subcommands. `/workspace-history` now accepts `settings`, `status`, `check` and `recover`.

### Migration notes

1. **Before switching versions**, inspect pending restores in the original session. Back up the workspace and state directory and close old sessions. Do not run writers with incompatible lease support together or downgrade while a journal contains `pendingLink`.
2. **Update shortcuts and configuration** using the table below. Local overrides take precedence over project settings. Session mode is independent. Each mode selector has its own `default` to clear that override.
3. **Verify the effective settings** with `/workspace-history status`. Check scope and permissions before using `/diff --undo` and `/undo --files-only --dry-run` on an eligible turn.

| Previous setting or command | Current equivalent |
| --- | --- |
| `observer` / `restore` / `legacy` | `readonly` / `review` / `direct` respectively. Old names still parse in `settings.json` and `config.json`. |
| `shortCommands` | Remove it. If names collide, Pi suffixes all duplicates; use the startup warning to identify this extension's commands. |
| `/workspace-history undo`, `/workspace-history redo`, `/workspace-history diff` | `/undo`, `/redo`, `/diff` respectively. |
| `/workspace-history on`, `/workspace-history off` | `/workspace-history settings` → recording. Use the page for a cross-session change, not a manual off/on edit. |
| `/workspace-history lang`, `/workspace-history language` | `/workspace-history settings` → language. For print-only use, set project defaults before starting Pi. |

- **New defaults:** `fileRestore: true`, `undoDefault: "ask"`, `protectUserChanges: false` and `projects: []`. `conversationRestore` inherits `treeRestore` when omitted; set it explicitly to control conversation undo independently. `treeRestore` and `gitActions` default to off. `untrackedFiles` still defaults to `"no"`.
- **History:** old turns without verified anchors are available for diffs only. Existing v2 journals continue forward; v3 resumes the recorded apply or compensation phase. See [recovery and troubleshooting](README.md#10-recovery-and-troubleshooting).

### Documentation

- Reorganized both READMEs around installation, a first undo/redo, [command examples](README.md#5-commands), [all 23 settings](README.md#6-configuration) and recovery.
- Added a Chinese changelog and expanded the bilingual [isolated-worktree proposal](docs/worktree-backend.md). It does not enable a runtime backend.

## 0.2.0

> [!NOTE]
> Historical behavior recorded in `88531a7`. The names and configuration below describe that baseline, not the current checkout. Use the [migration notes](#migration-notes) above before copying examples.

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
