import assert from "node:assert/strict";
import { once } from "node:events";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export interface Reply {
  at: "ready" | "select" | "confirm" | "after-read" | "done";
  text: string;
  choices?: string[];
}

// There is exactly one outstanding question per process, including at UI/model barriers.
async function ask(at: Reply["at"], text: string, choices?: string[]): Promise<string> {
  const answer = once(process, "message");
  process.send!({ at, text, choices } satisfies Reply);
  return (await answer)[0];
}

async function run(manifest: string, name: string, mode: "rpc" | "tui") {
  const cwd = process.cwd(), home = path.join(path.dirname(cwd), "home"), agentDir = path.join(home, ".pi", "agent");
  assert.equal(process.env.HOME, home);
  assert.equal(process.env.PI_CODING_AGENT_DIR, agentDir);
  const extension = fileURLToPath(new URL("../../extensions/index.ts", import.meta.url));
  let fetches = 0;
  globalThis.fetch = async () => { fetches++; throw new Error("network disabled in multi-host test"); };
  const from = pathToFileURL(manifest).href;
  const sdk: typeof import("@earendil-works/pi-coding-agent") = await import(import.meta.resolve("@earendil-works/pi-coding-agent", from));
  const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import(import.meta.resolve("@earendil-works/pi-ai", from));
  const faux = fauxProvider({ provider: "wsfp-offline", api: "wsfp-scripted", tokenSize: { min: 64, max: 64 } });
  const modelRuntime = await sdk.ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const manager = sdk.SessionManager.create(cwd, path.join(agentDir, "sessions"));
  const runtime = await sdk.createAgentSessionRuntime(async options => {
    const settingsManager = sdk.SettingsManager.create(cwd, agentDir, { projectTrusted: true });
    const services = await sdk.createAgentSessionServices({ cwd, agentDir, modelRuntime, settingsManager, resourceLoaderOptions: {
      noExtensions: true, additionalExtensionPaths: [extension], noSkills: true, noContextFiles: true,
      noPromptTemplates: true, noThemes: true,
    } });
    const result = await sdk.createAgentSessionFromServices({
      ...options, services, model: faux.getModel(), thinkingLevel: "off", tools: ["read", "write"],
    });
    assert.deepEqual(result.extensionsResult.errors, []);
    assert.deepEqual(result.extensionsResult.extensions.map(e => e.resolvedPath), [extension]);
    return { ...result, services, diagnostics: services.diagnostics };
  }, { cwd, agentDir, sessionManager: manager });
  const session = runtime.session;
  const errors: unknown[] = [], messages: string[] = [], tools: string[] = [], settled: boolean[] = [];
  const off = session.subscribe(e => {
    if (e.type === "tool_execution_end") tools.push(`${e.toolName}:${e.isError}`);
    if (e.type === "agent_settled") settled.push(e.aborted);
  });
  try {
    assert.equal(session.model?.provider, faux.provider.id);
    await session.bindExtensions({
      mode, onError: error => errors.push(error),
      uiContext: {
        ...session.extensionRunner.createContext().ui,
        notify: message => { messages.push(message); },
        select: async (title, choices) => (await ask("select", title, choices)) || undefined,
        confirm: async title => (await ask("confirm", title)) === "yes",
      },
      commandContextActions: {
        waitForIdle: () => session.waitForIdle(), reload: () => session.reload(),
        newSession: opts => runtime.newSession(opts), fork: (id, opts) => runtime.fork(id, opts),
        switchSession: (p, opts) => runtime.switchSession(p, opts),
        navigateTree: (target, opts) => session.navigateTree(target, opts),
      },
    });
    assert.deepEqual(errors, []);
    let task = await ask("ready", session.sessionId);
    while (task !== "close") {
      messages.length = tools.length = settled.length = 0;
      const calls = faux.state.callCount;
      if (task.startsWith("/")) {
        await session.prompt(task);
        assert.equal(faux.state.callCount, calls, `not dispatched as a command: ${task}`);
      } else {
        assert.ok(["read", "read-write", "write"].includes(task), task);
        const file = `${name}.txt`, done = fauxAssistantMessage("finished");
        const write = fauxAssistantMessage(fauxToolCall("write", { path: file, content: `${name}1\n` }), { stopReason: "toolUse" });
        if (task === "write") faux.appendResponses([write, done]);
        else {
          const read = fauxAssistantMessage(fauxToolCall("read", { path: file }), { stopReason: "toolUse" });
          // Hold the next model reply, not the read tool or an extension hook.
          faux.appendResponses([read, async () => {
            assert.deepEqual(tools, ["read:false"]);
            assert.equal(await ask("after-read", file), "resume");
            return task === "read" ? done : write;
          }]);
          if (task === "read-write") faux.appendResponses([done]);
        }
        await session.prompt(`${task} ${file}`);
        await session.waitForIdle();
        assert.deepEqual(tools, task.split("-").map(tool => `${tool}:false`), messages.join("\n"));
        assert.deepEqual(settled, [false]);
        assert.equal(session.getLastAssistantText(), "finished");
        if (task !== "read") {
          const anchor = manager.getBranch().at(-1);
          assert.ok(anchor?.type === "custom" && anchor.customType === "wsfp:turn", `write not recorded: ${messages.join("\n")}`);
        }
      }
      assert.deepEqual(errors, [], task);
      task = await ask("done", messages.join("\n"));
    }
  } finally {
    off();
    await runtime.dispose();
  }
  assert.deepEqual(errors, []);
  assert.equal(fetches, 0);
}

// Do not leave a parked model or dialog behind if the parent is terminated.
const orphaned = () => process.exit(1);
process.once("disconnect", orphaned);
try {
  await run(process.argv[2], process.argv[3], process.argv[4] === "tui" ? "tui" : "rpc");
} finally {
  process.off("disconnect", orphaned);
  process.disconnect();
}
