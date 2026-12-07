import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { makePlainGit } from "./helpers/fixture.ts";
import { Store } from "../src/store.ts";

test("损坏的 turns/journal 不会被静默当作空历史", async () => {
  const { root } = await makePlainGit();
  try {
    const store = new Store(path.join(root, ".history"), "s");
    await store.init();
    await fs.writeFile(store.turnsPath, "{broken\n");
    await assert.rejects(store.loadTurns(), /Invalid turn history/);
    await fs.writeFile(store.journalPath, "{broken\n");
    await assert.rejects(store.readJournal(), /Invalid restore journal|JSON/);
    await store.close();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("blob 内容或 id 损坏时失败闭合", async () => {
  const { root } = await makePlainGit();
  try {
    const store = new Store(path.join(root, ".history"), "s");
    await store.init();
    const ref = await store.putBlob(Buffer.from("good"));
    await fs.writeFile(path.join(store.objectsDir, ref.sha256.slice(0, 2), ref.sha256), "bad");
    await assert.rejects(store.getBlob(ref), /Blob verification failed/);
    await assert.rejects(store.getBlob({ sha256: "../bad", size: 3 }), /Invalid blob id/);
    await assert.rejects(store.putBlob(Buffer.from("good")), /Blob verification failed/);
    await store.close();
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
