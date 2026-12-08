import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";

const extension = fileURLToPath(new URL("../../extensions/index.ts", import.meta.url));

export async function runSafeGate(manifest: string): Promise<void> {
  const sandbox = process.cwd(), home = path.join(sandbox, "home"), agentDir = path.join(home, ".pi", "agent");
  const cwd = path.join(sandbox, "safe-repo"), file = "sample.txt";
  await fs.mkdir(cwd, { mode: 0o700 });
  process.chdir(cwd);
  await fs.writeFile(file, "v0\n");
  const git = (...args: string[]) => promisify(execFile)("git", args, { cwd });
  await git("init", "-q");
  await git("add", "--", file);
  await git("-c", "user.name=Pi test", "-c", "user.email=pi@example.invalid", "commit", "-qm", "v0");

  globalThis.fetch = async () => { throw new Error("network disabled in safe host integration"); };
  const from = pathToFileURL(manifest).href;
  const sdk: typeof import("@earendil-works/pi-coding-agent") = await import(import.meta.resolve("@earendil-works/pi-coding-agent", from));
  const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import(import.meta.resolve("@earendil-works/pi-ai", from));
  const faux = fauxProvider({ provider: "wsfp-safe-offline", api: "wsfp-safe-scripted", tokenSize: { min: 32, max: 32 } });
  const modelRuntime = await sdk.ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  faux.appendResponses([
    fauxAssistantMessage(fauxToolCall("write", { path: file, content: "v1\n" }, { id: "safe-write" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("safe turn finished"),
  ]);

  const errors: unknown[] = [];
  const notifications: string[] = [];
  const open = async (manager: SessionManager) => {
    const runtime = await sdk.createAgentSessionRuntime(async options => {
      const settingsManager = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: true });
      const services = await sdk.createAgentSessionServices({ cwd, agentDir, modelRuntime, settingsManager, resourceLoaderOptions: {
        noExtensions: true, additionalExtensionPaths: [extension], noSkills: true, noContextFiles: true,
        noPromptTemplates: true, noThemes: true,
      } });
      const result = await sdk.createAgentSessionFromServices({ ...options, services, model: faux.getModel(), thinkingLevel: "off", tools: ["write"] });
      assert.deepEqual(result.extensionsResult.errors, []);
      return { ...result, services, diagnostics: services.diagnostics };
    }, { cwd, agentDir, sessionManager: manager });
    const session = runtime.session;
    const ui = session.extensionRunner.createContext().ui;
    await session.bindExtensions({
      mode: "print",
      uiContext: { ...ui, notify: (message: string) => { notifications.push(message); } },
      onError: error => errors.push(error),
      commandContextActions: {
        waitForIdle: () => session.waitForIdle(), reload: () => session.reload(),
        newSession: opts => runtime.newSession(opts), fork: (id, opts) => runtime.fork(id, opts),
        switchSession: (p, opts) => runtime.switchSession(p, opts),
        navigateTree: (target, opts) => session.navigateTree(target, opts),
      },
    });
    return runtime;
  };
  const command = async (session: AgentSession, text: string) => {
    const calls = faux.state.callCount;
    await session.prompt(text);
    assert.equal(faux.state.callCount, calls, `command must not call the model: ${text}`);
  };
  const latestDigest = (before: number) => {
    const text = notifications.slice(before).join("\n");
    const digest = text.match(/[0-9a-f]{64}/)?.[0];
    assert.ok(digest, `missing dry-run digest in ${text}`);
    return digest;
  };

  const manager = sdk.SessionManager.create(cwd, path.join(agentDir, "sessions"));
  let runtime = await open(manager);
  try {
    await runtime.session.prompt("Write one safe change");
    assert.equal(await fs.readFile(file, "utf8"), "v1\n");
    await command(runtime.session, "/workspace-history undo --files-only");
    assert.equal(await fs.readFile(file, "utf8"), "v1\n", "observer must block writes");
    let before = notifications.length;
    await command(runtime.session, "/workspace-history undo --files-only --dry-run");
    latestDigest(before);
  } finally { await runtime.dispose(); }

  await fs.mkdir(path.join(cwd, ".pi"), { mode: 0o700, recursive: true });
  await fs.writeFile(path.join(cwd, ".pi", "settings.json"), JSON.stringify({
    workspaceHistoryForPi: { mode: "restore", shortCommands: false, untrackedFiles: "no" },
  }));
  runtime = await open(manager);
  try {
    let before = notifications.length;
    await command(runtime.session, "/workspace-history undo --files-only --dry-run");
    const undoDigest = latestDigest(before);
    await command(runtime.session, `/workspace-history undo --files-only --apply=${undoDigest}`);
    assert.equal(await fs.readFile(file, "utf8"), "v0\n");

    before = notifications.length;
    await command(runtime.session, "/workspace-history redo --files-only --dry-run");
    const redoDigest = latestDigest(before);
    assert.notEqual(redoDigest, undoDigest);
    await command(runtime.session, `/workspace-history redo --files-only --apply=${redoDigest}`);
    assert.equal(await fs.readFile(file, "utf8"), "v1\n");
    assert.deepEqual(errors, []);
  } finally { await runtime.dispose(); }
  console.log("SAFE_HOST_GATE_OK");
}
