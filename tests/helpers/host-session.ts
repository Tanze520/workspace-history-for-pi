import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import type { TurnRecord } from "../../src/types.ts";

const extension = fileURLToPath(new URL("../../extensions/index.ts", import.meta.url));
const file = "sample.txt", prompt = "Update the same file again.";
const versions = ["v0\r\n", "\ufeffv1: 一\r\n", "\ufeffv2: 二\r\nlast"];
const digest = (s: string) => createHash("sha256").update(s).digest("hex");

/** Commands may append private redo markers to the landed leaf; they must not add or lose any conversation IDs. */
function assertBranch(manager: SessionManager, leaf: string | null) {
  const expected = leaf === null ? [] : manager.getBranch(leaf).map(e => e.id);
  const branch = manager.getBranch();
  assert.deepEqual(branch.slice(0, expected.length).map(e => e.id), expected);
  assert.ok(branch.slice(expected.length).every(e => e.type === "custom" && e.customType === "wsfp:redo"),
    `unexpected entries after host leaf ${leaf}: ${branch.map(e => e.id)}`);
}

async function records(session: AgentSession): Promise<TurnRecord[]> {
  const ledger = path.join(session.sessionManager.getCwd(), ".pi/agent/state/workspace-history-for-pi/sessions", session.sessionId, "turns.jsonl");
  return (await fs.readFile(ledger, "utf8")).trimEnd().split("\n").map(line => JSON.parse(line));
}

export async function runGate(manifest: string): Promise<void> {
  const sandbox = process.cwd(), home = path.join(sandbox, "home"), agentDir = path.join(home, ".pi", "agent");
  assert.equal(process.env.HOME, home);
  assert.equal(process.env.PI_CODING_AGENT_DIR, agentDir);
  const cwd = path.join(sandbox, "repo");
  await fs.mkdir(cwd, { mode: 0o700 }); // Must not already exist. All Git, tool and restore operations run here.
  process.chdir(cwd);
  await fs.mkdir(path.join(cwd, ".pi"), { mode: 0o700 });
  await fs.writeFile(path.join(cwd, ".pi/settings.json"), JSON.stringify({
    workspaceHistoryForPi: { mode: "direct", untrackedFiles: "all", treeRestore: true, gitActions: false },
    compaction: { enabled: false }, retry: { enabled: false },
  }));
  await fs.writeFile(file, versions[0]);
  const git = (...args: string[]) => promisify(execFile)("git", args, { cwd });
  await git("init", "-q");
  await git("add", "--", file, ".pi/settings.json");
  await git("-c", "user.name=Pi test", "-c", "user.email=pi@example.invalid", "commit", "-qm", "v0");
  const head = (await git("rev-parse", "HEAD")).stdout;
  const assertBytes = async (n: number) => assert.deepEqual(await fs.readFile(file), Buffer.from(versions[n]), `expected v${n}`);

  let fetches = 0;
  globalThis.fetch = async () => { fetches++; throw new Error("network disabled in host integration test"); };
  // Resolve both public ESM exports from the same installed host (not from the extension checkout).
  const from = pathToFileURL(manifest).href;
  const sdk: typeof import("@earendil-works/pi-coding-agent") = await import(import.meta.resolve("@earendil-works/pi-coding-agent", from));
  const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import(import.meta.resolve("@earendil-works/pi-ai", from));
  // The faux provider scripts only the model stream. Pi runs its real write and edit tools.
  const faux = fauxProvider({ provider: "wsfp-offline", api: "wsfp-scripted", tokenSize: { min: 64, max: 64 } });
  const modelRuntime = await sdk.ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  for (const n of [1, 2]) {
    const call = n === 1 ? fauxToolCall("write", { path: file, content: versions[1] }, { id: "write-1" }) :
      fauxToolCall("edit", { path: file, edits: [
        { oldText: "一\n", newText: "二\nlast" }, { oldText: "v1", newText: "v2" },
      ] }, { id: "edit-2" });
    faux.appendResponses([
      fauxAssistantMessage(call, { stopReason: "toolUse" }),
      fauxAssistantMessage(`finished ${n}`),
    ]);
  }
  faux.appendResponses([fauxAssistantMessage("nothing to write")]);

  const errors: unknown[] = [];
  const landings: Array<{ target: string; leaf: string | null; cancelled: boolean }> = [];
  const open = async (manager: SessionManager, cancelSelection?: () => Promise<undefined>) => {
    // SDK examples 06-extensions and 13-session-runtime: use the file loader and bind lifecycle/command actions.
    const runtime = await sdk.createAgentSessionRuntime(async options => {
      assert.equal(options.cwd, cwd);
      const settingsManager = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: true });
      const services = await sdk.createAgentSessionServices({ cwd, agentDir, modelRuntime, settingsManager, resourceLoaderOptions: {
        noExtensions: true, additionalExtensionPaths: [extension], noSkills: true, noContextFiles: true,
        noPromptTemplates: true, noThemes: true,
      } });
      assert.ok(settingsManager.isProjectTrusted());
      const result = await sdk.createAgentSessionFromServices({ ...options, services, model: faux.getModel(), thinkingLevel: "off", tools: ["write", "edit"] });
      assert.deepEqual(result.extensionsResult.errors, []);
      assert.deepEqual(result.extensionsResult.extensions.map(e => e.resolvedPath), [extension]);
      return { ...result, services, diagnostics: services.diagnostics };
    }, { cwd, agentDir, sessionManager: manager });
    const session = runtime.session;
    assert.equal(session.model?.provider, faux.provider.id);
    await session.bindExtensions({
      mode: cancelSelection ? "tui" : "print",
      // Only the UI input is scripted (Escape); the actual SDK decides whether to commit navigation.
      uiContext: cancelSelection ? { ...session.extensionRunner.createContext().ui, select: cancelSelection } : undefined,
      onError: err => errors.push(err),
      commandContextActions: {
        waitForIdle: () => session.waitForIdle(), reload: () => session.reload(),
        newSession: opts => runtime.newSession(opts), fork: (id, opts) => runtime.fork(id, opts),
        switchSession: (p, opts) => runtime.switchSession(p, opts),
        navigateTree: async (target, opts) => {
          const result = await session.navigateTree(target, opts);
          landings.push({ target, leaf: manager.getLeafId(), cancelled: result.cancelled });
          return result;
        },
      },
    });
    return runtime;
  };

  const manager = sdk.SessionManager.create(cwd, path.join(agentDir, "sessions"));
  const runtime = await open(manager);
  const session = runtime.session;
  // Check both the host's immediate navigation result (before extension bookkeeping) and the branch after dispatch.
  const command = async (s: AgentSession, cmd: string, n: number, leaf: string | null, target?: string) => {
    const calls = faux.state.callCount, previous = landings.length;
    await s.prompt(cmd);
    assert.deepEqual(errors, [], cmd);
    assert.equal(faux.state.callCount, calls, `not dispatched as an extension command: ${cmd}`);
    assert.deepEqual(landings.slice(previous), target ? [{ target, leaf, cancelled: false }] : [], cmd);
    assertBranch(s.sessionManager, leaf);
    await assertBytes(n);
  };
  const toolEnds: string[] = [], settled: boolean[] = [];
  const off = session.subscribe(e => {
    if (e.type === "tool_execution_end") toolEnds.push(`${e.toolCallId}:${e.toolName}:${e.isError}`);
    if (e.type === "agent_settled") settled.push(e.aborted);
  });
  const turns: TurnRecord[] = [];
  try {
    for (const n of [1, 2]) {
      await session.prompt(prompt);
      assert.deepEqual(errors, [], `host extension errors during turn ${n}`);
      assert.equal(session.getLastAssistantText(), `finished ${n}`);
      assert.equal(faux.state.callCount, n * 2);
      const tool = n === 1 ? "write" : "edit";
      assert.equal(toolEnds[n - 1], `${tool}-${n}:${tool}:false`);
      await assertBytes(n);
      const branch = manager.getBranch();
      const users = branch.filter(e => e.type === "message" && e.message.role === "user");
      const final = branch.findLast(e => e.type === "message" && e.message.role === "assistant");
      const anchor = branch.at(-1);
      assert.equal(users.length, n);
      const user = users[n - 1];
      assert.ok(user.type === "message" && user.message.role === "user");
      assert.deepEqual(user.message.content, [{ type: "text", text: prompt }]);
      assert.ok(final && anchor?.type === "custom" && anchor.customType === "wsfp:turn", `missing settled turn ${n}`);
      const stored = await records(session);
      assert.equal(stored.length, n, `turn ${n} missing or duplicated`);
      const turn = stored[n - 1];
      assert.deepEqual(stored.slice(0, -1), turns, "earlier records must not be rebound to an equal prompt");
      const expected = { seq: n, sessionId: manager.getSessionId(), prompt, userEntryId: user.id,
        beforeLeafId: user.parentId ?? "", finalLeafId: final.id, anchorVersion: 2, canUndoConversation: true };
      assert.partialDeepStrictEqual(turn, expected);
      assert.partialDeepStrictEqual(turn.projects[0].files[0], { tool, origin: "tool-matched", proofVersion: 2 });
      assert.partialDeepStrictEqual(anchor.data, { id: turn.id, userEntryId: user.id, finalLeafId: final.id, anchorVersion: 2 });
      assert.equal(anchor.parentId, final.id);
      assert.deepEqual(turn.projects.flatMap(p => p.files.map(f => [p.project, f.path, f.before?.sha256, f.after?.sha256])),
        [[".", file, digest(versions[n - 1]), digest(versions[n])]]);
      turns.push(turn);
    }
    assert.notEqual(turns[0].userEntryId, turns[1].userEntryId);
    const [one, two] = turns;
    const current = manager.getLeafId();
    await command(session, "/undo", 1, current); // print default: files only
    await command(session, "/redo", 2, current);
    await command(session, "/undo --with-conversation", 1, manager.getEntry(two.userEntryId)!.parentId, two.userEntryId);
    await command(session, "/redo", 2, two.finalLeafId, two.finalLeafId);
    await command(session, "/undo --with-conversation", 1, manager.getEntry(two.userEntryId)!.parentId, two.userEntryId);
    await command(session, "/undo --with-conversation", 0, manager.getEntry(one.userEntryId)!.parentId, one.userEntryId);
    await command(session, "/redo", 1, one.finalLeafId, one.finalLeafId);
    await command(session, "/redo", 2, two.finalLeafId, two.finalLeafId);

    session.setActiveToolsByName([]);
    assert.deepEqual(session.getActiveToolNames(), []);
    await session.prompt("Reply without tools.");
    assert.equal(session.getLastAssistantText(), "nothing to write");
    assert.deepEqual(settled, [false, false, false]);
    assert.equal(toolEnds.length, 2);
    assert.deepEqual(await records(session), turns);
    // A real conversation-only turn moved the semantic leaf. A combined undo of the prior write is now unsafe.
    await command(session, "/undo --with-conversation", 2, manager.getLeafId());
    await command(session, "/undo", 2, manager.getLeafId());
    // Abort through the same session entry point as Escape, before any tool can run.
    faux.appendResponses([() => {
      void session.abort();
      return fauxAssistantMessage("interrupted");
    }]);
    await session.prompt("Stop before answering.");
    assert.equal(settled.at(-1), true);
    const marker = manager.getBranch().findLast(e => e.type === "custom" && e.customType === "wsfp:coverage");
    assert.ok(marker?.type === "custom");
    assert.equal((marker.data as { aborted?: boolean }).aborted, true);
    await command(session, "/undo --files-only", 2, manager.getLeafId());
    assert.equal((await session.navigateTree(one.finalLeafId, { summarize: false })).cancelled, false);
    assert.equal(manager.getLeafId(), one.finalLeafId);
    await assertBytes(1); // native tree hook, not a slash command
  } finally {
    off();
    await runtime.dispose();
  }

  // New Pi 1.8 sessions start with model/thinking/system entries. Exercise the supported
  // root-user layout separately, by importing the actual first-turn branch without its setup
  // prefix. Do not manufacture user events or touch the extension's real ledger/blobs/IDs.
  const [one] = turns;
  const branch = manager.getBranch(one.finalLeafId);
  const i = branch.findIndex(e => e.id === one.userEntryId);
  assert.ok(i >= 0);
  const rootManager = sdk.SessionManager.inMemory(cwd, undefined, [manager.getHeader()!, { ...branch[i], parentId: null }, ...branch.slice(i + 1)]);
  assert.equal(rootManager.getSessionId(), manager.getSessionId());
  assert.equal(rootManager.getEntry(one.userEntryId)?.parentId, null);
  const replay = await open(rootManager);
  try {
    // A resumed session may append thinking metadata. Select its recorded round end first.
    await replay.session.navigateTree(one.finalLeafId, { summarize: false });
    await command(replay.session, "/undo --with-conversation", 0, null, one.userEntryId);
    await command(replay.session, "/redo", 1, one.finalLeafId, one.finalLeafId);
  } finally { await replay.dispose(); }

  let selections = 0;
  const cancel = await open(rootManager, async () => { selections++; return undefined; });
  try {
    const before = rootManager.getLeafId();
    assert.equal((await cancel.session.navigateTree(one.userEntryId, { summarize: false })).cancelled, true);
    assert.equal(selections, 1);
    assert.equal(rootManager.getLeafId(), before, "Escape must not move the branch");
    await assertBytes(1);
  } finally { await cancel.dispose(); }
  assert.equal(faux.state.callCount, 6);
  assert.equal(faux.getPendingResponseCount(), 0);
  assert.equal((await git("rev-parse", "HEAD")).stdout, head);
  await git("diff", "--cached", "--exit-code");
  assert.equal(fetches, 0);
  assert.deepEqual(errors, []);
  console.log("HOST_GATE_OK");
}
