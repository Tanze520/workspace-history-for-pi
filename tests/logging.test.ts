import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { makePlainGit, write } from "./helpers/fixture.ts";
import { createHarness } from "./helpers/harness.ts";

test("settings.log=true 在项目状态目录生成日志", async () => {
  const { root } = await makePlainGit();
  try {
    await write(root, ".pi/settings.json", JSON.stringify({ workspaceHistoryForPi: { log: true } }));
    const h = await createHarness({ cwd: root });
    await h.runTurn("edit", () => write(root, "a.c", "changed\n"));
    const file = path.join(h.state()!.storage!.stateDir, "logs", "workspace-history.log");
    const text = await fs.readFile(file, "utf8");
    assert.match(text, /session_start ok/);
    assert.match(text, /turn recorded/);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
