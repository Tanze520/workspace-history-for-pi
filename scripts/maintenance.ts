/** Explicit maintenance only. Never infer a workspace from cwd or navigate/restore a worktree. */
import { promises as fs } from "node:fs";
import { resolveStorage } from "../src/config.ts";
import { Store } from "../src/store.ts";
import { assertNoPendingGitIntent } from "../src/git-actions.ts";

async function main(args: string[]): Promise<void> {
  const [action, dir, session, digest] = args;
  if (!dir || !((["gc", "resume-prune"].includes(action) && args.length === 2) || (["inspect-tail", "release-crashed-lease"].includes(action) && args.length === 3) || (action === "repair-tail" && args.length === 4 && /^[a-f0-9]{64}$/.test(digest)))) {
    throw new Error("usage: maintenance.ts gc|resume-prune ROOT | inspect-tail|release-crashed-lease ROOT SESSION_ID | repair-tail ROOT SESSION_ID DIGEST");
  }
  const root = await fs.realpath(dir);
  const storage = await resolveStorage(root, ".pi", { trusted: false });
  if (!(await fs.lstat(storage.stateDir)).isDirectory()) throw new Error("Not an existing workspace-history state directory");
  const store = new Store(storage.stateDir, session ?? "offline-maintenance", { workspaceRoot: root });
  if (action === "gc") {
    // collectGarbage owns the offline lock and refuses if any session may be live.
    console.log(JSON.stringify(await store.collectGarbage()));
    return;
  }
  if (action === "resume-prune") { await store.resumeCleanup(); console.log("Prune journal reconciled"); return; }
  if (!(await fs.lstat(store.sessionDir)).isDirectory()) throw new Error("Not an existing session");
  if (action === "release-crashed-lease") { await store.recoverSessionLease(); console.log("Session lease reconciled"); return; }
  if (action === "inspect-tail") {
    const { turns, tail } = await store.readTurnHistory();
    console.log(JSON.stringify({ validTurns: turns.length, tail: tail ?? null }));
    return;
  }
  await store.openSession();
  try {
    await store.withWorkspaceWrite(async () => {
      await assertNoPendingGitIntent(store);
      if (await store.readJournal()) throw new Error("Resolve pending file restoration first");
      console.log(JSON.stringify(await store.recoverTurnHistoryTail(digest)));
    });
  } finally { await store.close(); }
}

try { await main(process.argv.slice(2)); }
catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
