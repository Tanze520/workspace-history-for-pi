import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { tmpDir, write } from "./helpers/fixture.ts";
import { readContent } from "../src/util.ts";

test("readContent 读取普通文件，ENOENT/ENOTDIR 才表示路径不存在", async () => {
  const root = await tmpDir("wsfp-util");
  try {
    const file = path.join(root, "normal.txt");
    await write(root, "normal.txt", "content\n");
    const content = await readContent(file);
    assert.equal(content.kind, "file");
    if (content.kind === "file") assert.equal(content.data.toString("utf8"), "content\n");

    assert.deepEqual(await readContent(path.join(root, "missing", "child")), { kind: "absent" });
    await assert.rejects(readContent(root), /Not a regular file/);
    await assert.rejects(readContent(file, 2), /budget/);

    // Use a regular file as a parent to trigger ENOTDIR without relying on permission checks.
    await write(root, "not-a-directory", "x\n");
    assert.deepEqual(await readContent(path.join(root, "not-a-directory", "child")), { kind: "absent" });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
