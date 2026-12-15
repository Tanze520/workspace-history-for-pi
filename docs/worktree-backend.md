# Isolated worktree backend

**English** | [中文](worktree-backend.zh.md) · [User guide](../README.md) · [Changelog](../CHANGELOG.md)

## 1. Status

> [!IMPORTANT]
> **Design proposal only. Not implemented. No target release.** The extension currently restores files in place. There is no backend selector, automatic worktree creation or export command. `readonly`, `review` and `direct` are permission modes, not isolation levels.

For today's behavior see [modes](../README.md#4-modes) and [recovery](../README.md#10-recovery-and-troubleshooting). Below, “must” states an acceptance condition for a future implementation, not a guarantee of the current extension.

## 2. Problem

Today the agent, the editor and the restore engine can all write the same files. A preview can detect that a file changed **before** the check. Another process can still save it **between** the final check and replacement. The workspace lock coordinates cooperating Pi processes, not external writers.

`review` requires the digest of a files-only plan and uses Journal v3 to attempt compensation on failure. `direct` uses forward-only Journal v2 and can also authorize conversation or Git operations. Neither transaction can make a multi-file write atomic. `readonly` prevents this extension from restoring files, not the agent from editing them.

## 3. Goals and non-goals

- Run the agent, tools and ordinary restores against a disposable **execution workspace**. Leave the user's **source workspace** unchanged until a separate file export is approved.
- Let the user compare the two workspaces, inspect a complete change manifest and decline it without having to undo agent writes in the source.
- Make interruptions diagnosable and recoverable without guessing which files, transactions or directories belong to the extension.

This is not a backup, proof of authorship, a way to reverse arbitrary Git commands or an atomic transaction spanning files, conversation and Git. The first export must not publish commits, branches, index changes or conversation state.

## 4. Isolation boundaries

A [linked Git worktree](https://git-scm.com/docs/git-worktree) is not a sandbox. A different working directory alone cannot meet the source protection requirement.

| Boundary | What a linked worktree provides | What the backend must still enforce |
| --- | --- | --- |
| Files | A separate checkout | Prevent writes through absolute paths, symlinks, hard links or redirected parents into the source |
| HEAD and index | Per-worktree HEAD and index | Verify the execution root, repository identity, expected HEAD and index independently of the source |
| Git metadata | Shared object database, most refs and normally repository configuration | Prevent mutations of source refs, configuration and administrative data, even by child processes |
| Tool access | No OS access restrictions | Constrain shell commands, tools and descendants; do not expose unauthorized source data or credentials |

Even registering or removing a linked worktree can write the common Git directory. If the proposed setup cannot keep source metadata read-only, use an independently provisioned repository or refuse setup. A detached HEAD alone is not sufficient. Never silently fall back to running the agent in the source.

## 5. Architecture and authority

```text
Source workspace ── authorized read-only baseline ──► Execution workspace
       ▲                                           │ agent + local history
       │                                           ▼
       └── separate approved writer ◄── reviewed file manifest
```

- **Provisioner:** resolve roots with `realpath`, reject overlaps and bind each execution to a distinct scope, state directory and lock namespace. Check directory and repository identities, not just path strings.
- **Execution side:** own only its history, journals and files. Never treat a persisted absolute path, a session ID or a prior approval as write authority.
- **Comparison side:** read only authorized content from both scopes, without writing either worktree. A truncated diff is not a manifest.
- **Source writer:** the only component allowed to apply an approved file plan. It must be separate from agent tool access and must recheck trust, scope, permissions and file state.

## 6. Lifecycle

| Phase | Required behavior on exit or interruption |
| --- | --- |
| Prepare | Record execution identity, source baseline and resource reservations before admitting tools. On partial setup, quarantine unverified artifacts. |
| Run | Keep tool operations and history inside the execution scope. Stop admitting work on loss of trust, recording permission or scope identity. |
| Compare | Freeze or revalidate the execution result. Record all proposed changes, exclusions and coverage gaps. A stale plan requires another comparison. |
| Review | Accept or reject an exact manifest. On rejection, write nothing to the source. Retain or discard execution data only by policy or user choice. |
| Apply | Recheck both sides under the required locks and durably publish recovery evidence before the first source write. |
| Finish | Verify the result, finalize history, then retire the journal and release leases. Leave uncertain state for inspection. |

Startup must distinguish incomplete provisioning, an active execution, a pending export and interrupted cleanup. Scanning for a directory name or finding an old timestamp is never proof that it can be deleted.

## 7. Plain Git and Android repo

**Plain Git.** Start from a verified commit. Record unrelated dirty paths as out of scope or reject setup; never silently import staged changes or local edits. A path with a dirty source baseline cannot be exported as though its baseline were HEAD.

**Android `repo`.** The [current in-place scope rules](../README.md#7-git-and-android-repo) support selection and verified nested projects. The initial isolation proposal is deliberately stricter:

1. Pin the root and the digest of `.repo/project.list`. Map every listed project to its canonical source and execution identities, even when only a subset is authorized for changes.
2. Intersect the requested `projects` with the startup scope. Do not populate or export excluded content just because a mapping exists. A missing project, changed manifest, alias or ambiguous ownership blocks setup or invalidates the plan.
3. Reject nested layouts initially. Supporting them later requires proof of unique ownership for every path, no duplicate parent capture and no export through an excluded project.
4. Treat `rootFiles` as explicit, root-session-only entries outside all projects. Do not copy `.repo/` or reuse its metadata as an execution checkout.

If the complete mapping or its cost cannot be verified, refuse the isolated run. Do not quietly reduce the project set or substitute the in-place backend.

## 8. Seed files and capture policy

A **seed** is source content explicitly copied in addition to the verified checkout. It is not the same as a change captured while the agent runs.

- Do not implicitly import secrets, ignored or untracked content, dirty files, Git metadata, state directories, hard links or special files. A Git-visible path is not proof that its content is safe to disclose.
- Require an explicit allowlist for each root file, untracked seed or permitted local edit. Verify parent and leaf identity, hash the source before and after copying and verify the destination. If a source disappears or changes, report a conflict rather than interpreting it as an approved deletion.
- Keep three states distinct: **verified absent**, **present with verified content**, and **excluded or unknown**. Only verified absence can authorize a creation. A failed read is not absence.
- Apply [capture and origin rules](../README.md#8-capture-and-safeguards) inside the execution workspace. `untrackedFiles: "agent"` may record new tool targets there; it is not a seed or export permission. A tool match does not prove exclusive authorship.

## 9. Command behavior under the proposal

| Operation | Execution scope | Source scope |
| --- | --- | --- |
| `/diff` | Inspect recorded turns | A future comparison may read authorized paths on both sides. No writes. |
| File dry run | Check an execution restore plan | A separate export preview checks both sides. Neither preview authorizes a source write. |
| `/undo` and `/redo` | Restore within this execution's history and permissions | Never replay into the source or another execution. Do not transfer redo entries. |
| `/tree` | Navigate the conversation. File sync, if supported, needs explicit permission and a verified matching execution. | Never sync source files or switch the source branch. |
| Recovery | Resume only a journal owned by this execution | Never use an ordinary file journal to authorize an export or its recovery. |

Bind each conversation operation to its execution identity and verified turn anchors. Independent navigation invalidates redo without resetting file-only undo state. If future compound navigation fails after files changed, compensate only verified writes and preserve the journal on failure. Do not promise atomic navigation.

## 10. Export review and application

An isolated result is **not** a patch to apply blindly. The source writer must follow a separate approval protocol, even when the execution mode is `direct`.

1. **Build the manifest.** Bind the format version, execution and source identities, project mapping, baseline, policy and selection. List each relative path, create/replace/delete action, expected source state and proposed state, including content hashes, types and modes. Record exclusions, gaps and origin evidence.
2. **Check all paths.** Validate the project set, HEAD and index identities, parents, current files and required objects. Reject ambiguous paths or incomplete coverage for the proposed changes. Never infer deletion from a missing snapshot.
3. **Review.** Present the full operation list and a digest over the complete manifest. Mark truncated previews. An ordinary undo digest, a displayed patch or a prior export approval is insufficient.
4. **Revalidate and apply.** Acquire locks in a deterministic order. Recheck trust, policy, identities, contents and digest. A changed plan requires new approval. Journal confirmed operations before writing, recheck each destination immediately before replacement and use destination-local staging. Never rename directly across scopes.
5. **Verify and close.** Report what actually landed. Do not mark the execution exported or discard recovery evidence until verification and bookkeeping succeed.

**Example:** the approved baseline is `port=8080` and the result is `port=9090`. If an editor saves `port=7777` in the source before application, refuse the stale plan and preserve the edit. A matching execution fingerprint cannot override that source conflict.

## 11. Failures and recovery

Existing [v2/v3 file journals](../README.md#10-recovery-and-troubleshooting) are not a cross-workspace transaction format. An export needs its own reviewed recovery contract and must bind both roots, the approved manifest, progress, rescue data and any staged file identity.

- **Before publication:** no source writes. Stage, sync, verify and publish without replacing another transaction. Uncertain publication or ownership must block a second attempt until reconciled.
- **After publication:** distinguish pending, landed and compensated steps using recorded source and target states. Recheck capabilities before further writes. If another process saved a third state, stop and preserve it.
- **During compensation:** reverse verified changes only, in reverse order. Retain the journal and rescue objects on conflict, permission loss or failure. Report any mismatch between conversation and files.
- **During cleanup:** remove only proven transaction artifacts. A temporary link needs identity, content, mode, link-count and phase checks comparable to `pendingLink`. Never sweep unknown files or discard an active lease.

## 12. Resource and disk limits

Apply the existing file, turn, path, timeout, Git output and concurrency budgets to capture. Account separately for checkout data, seed copies, object storage, export staging and rescue copies. Check logical quotas and physical space on each affected filesystem before reserving work. An independent state directory must not bypass workspace-wide limits.

Track reservations through interruption and garbage collection. Refuse work when capacity is uncertain. Cleanup must not reclaim an active execution, a pending export or a referenced rescue object.

## 13. Configuration and compatibility

No new public option is defined here. [Current configuration](../README.md#6-configuration) remains authoritative. A future backend must preserve these boundaries:

- `enabled` and project trust are checked throughout the lifecycle. Revoking recording must invalidate an in-flight capture, including an off/on cycle identified by the internal `recordingEpoch`. A new session cannot inherit a previous export approval.
- `readonly` forbids restore and export writes. `review` stays files-only with explicit approval. `direct` does not grant automatic access to the source. `fileRestore: false` blocks all file restoration and export writes.
- `undoDefault` chooses an action, not a workspace. Honor the existing `conversationRestore` inheritance rule without implicitly enabling `treeRestore` or `gitActions`. Leave Git rollback disabled in isolation until separately reviewed.
- `--path`, `--project` and `--safe-only` select execution files, not source permissions. Apply `protectUserChanges` at each relevant boundary. `--allow-mixed` cannot authorize export or waive a source conflict.
- Do not reinterpret old history as belonging to a new execution. Keep current in-place recovery available for its own journals without silently converting them.

## 14. Proposed implementation stages

Each stage needs a separate design review and a small, independently testable change. The file names below are integration points in the current codebase, not implemented backend interfaces.

| Stage | Review scope | Exit criterion |
| --- | --- | --- |
| 1. Prove containment | Execution environment and `src/workspace.ts` | A plain Git run can be provisioned or refused without altering the source. Verify child-process restrictions and repository identity. |
| 2. Isolate history | `src/store.ts`, `src/store-lock.ts`, `src/store-maintenance.ts` | Independent locks and leases, bounded storage and safe cleanup after a crash |
| 3. Capture and compare | `src/capture.ts`, `src/provenance.ts`, `src/diff.ts`, `src/restore.ts` | Explicit seed policy, gap detection and reproducible read-only comparison |
| 4. Integrate Pi | `src/controller.ts`, `src/history.ts`, `src/settings-ui.ts` | Explicit selection, permission revocation and navigation tested with real Pi; no implicit source writer |
| 5. Review file export | `src/restore.ts`, `src/store-records.ts`, `src/store-fs.ts` | Dedicated approval and recoverable source writes pass fault injection |
| 6. Qualify Android `repo` | Scope, project mapping, budgets and host tests | Complete multi-project verification, including refused layouts, before offering Android support |

## 15. Acceptance tests

Run these in disposable repositories. Capture the original worktree contents, modes, HEAD, index, refs and relevant Git metadata before each test. Before approval, assert that execution has not changed the source. After approval, verify only approved paths changed and Git state did not.

| Test area | Required evidence |
| --- | --- |
| Plain Git and Android `repo` | Real Pi sessions for each supported layout, dirty baselines, allowlists, project removal, changed manifests and nested-project rejection |
| Isolation | Tests for tools and child processes, paths outside scope, redirected parents, ignored content, hard links and shared Git metadata |
| Commands | All three modes, selective undo/redo, conversation-only turns, cancelled navigation, stale redo and session restart |
| Approval | Truncated previews, changed selections, altered source or execution files, stale digests, cross-session revocation and concurrent exports |
| Fault injection | Interrupt immediately before and after each export boundary: journal publication, each file write, progress update, compensation, history finalization and cleanup |
| Resources | Disk full, quota exhaustion, orphaned stages, active leases, interrupted pruning and repeated recovery without duplicate writes |

A passing in-place restore suite is necessary, not sufficient. Until these checks pass, do not advertise isolation or expose an automatic backend.

## 16. Open decisions

- Which platforms can enforce source protection for all agent tools and subprocesses? When is an independent repository required instead of a linked worktree?
- How should users approve dirty seed files and review deletions, symlinks, permissions and binary content?
- Which workspace owns export recovery, and how should lock ordering, permission revocation and session changes interact?
- Can large Android trees meet disk and setup-time budgets? What evidence would permit nested projects or lazy provisioning?
- How long should rejected or interrupted executions be retained, and who approves their deletion?

**Today:** if you need a separate checkout, provision a disposable environment yourself and use [the current commands](../README.md#5-commands). A manual linked worktree still shares Git metadata; use stronger isolation when that is unacceptable.
