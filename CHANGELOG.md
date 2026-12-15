# Changelog

## Unreleased

### Added

- Traditional Chinese (`zh-Hant`) is a third UI language. The settings page cycles 简体中文 → 繁體中文 → English; `zh_TW`, `zh_HK`, `zh-MO` and `zh-Hant` locales select it automatically, and locale spellings such as `zh-TW` or `zh_HK` are accepted wherever `language` is configured.
- `/workspace-history settings` now edits all options with local overrides, reset, validation and confirmation. Advanced changes take effect after `/reload`.
- File-only undo state persists independently of redo. New file journals finalize history before clearing; failed captures block unsafe fallback, and conversation-only turns have a private boundary.
- Added independent file and conversation restore controls, optional tool-path confirmation, `untrackedFiles: "agent"`, repo project selection, per-file/project undo, `/diff --undo|--redo` and permission diffs.
- Detect excluded untracked path additions, deletions and renames even inside existing directories. Partial records now block silent cross-turn undo.
- Check per-call file fingerprints. Show tool-matched, mixed and unknown origins in diffs and previews. Add `--safe-only` for selective undo and require `--allow-mixed` for review of protected mixed edits.
- Fixed checkout target verification, incompatible redo arguments and duplicate capture of manifest-listed nested projects.

### Fixed

- Validate exact Pi edit results before marking them tool-matched. Treat unverifiable edits, including legacy edit matches, as unknown.
- Authorize worktree payloads against Git visibility, including replacements after staged deletion. Compare excluded paths by metadata to detect additional coverage gaps.
- Confirm direct mode even when inherited. Synchronize recording revocation across sessions and retain file application state across tree navigation.
- Publish the initial restore journal without overwriting existing transactions and recover verified temporary links left by interrupted file creation.

### Removed

- `/workspace-history on`, `/workspace-history off`, `/workspace-history lang` and `/workspace-history language` are replaced by `/workspace-history settings`; typing them now prints the usage. In print mode, edit `<state directory>/config.json` (`enabled`, `language`, `mode`) or `.pi/settings.json` by hand.
- `/workspace-history undo`, `/workspace-history redo` and `/workspace-history diff` are gone; the commands are `/undo`, `/redo` and `/diff`, and `/workspace-history` keeps `settings | status | recover`. The `shortCommands` setting is gone with them: the three commands are always registered.

### Changed

- Owner and permission bits are no longer checked anywhere: not for the state directory's ancestors (refusing group- or world-writable parents, which umask 0002 produces for every project directory, made the extension unusable on ordinary developer machines), not for the state directory or its files, and not for lock files. Any user can use it in any permission configuration; only structural problems are still refused (symlinks, non-directories, non-regular files, hard links). New directories and files are still created 0700 / 0600; an existing state tree is used with its own modes.
- Root loose files (`rootFiles`) are shown everywhere by their path relative to the workspace root (`envsetup.sh`), like `/diff` always did; the undo menu, dry-run and patch title no longer add a `[root]` prefix.
- The default language is English when nothing is configured (it used to be Chinese); `zh` keeps meaning Simplified Chinese.
- When another extension or prompt template registers the same command name, pi suffixes every duplicate (`/undo:1`, `/undo:2`) and plain `/undo` stops working for everyone; at startup this extension reports the name it ended up with. The only way to avoid that is to remove or disable the other extension with the same command.
- Modes are renamed: `observer` → `readonly`, `restore` → `review`, `legacy` → `direct`. The old names remain accepted as aliases in `settings.json` and `config.json`, and are stored under the new names. Status and `/workspace-history status` show the Chinese or English gloss next to the name.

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
