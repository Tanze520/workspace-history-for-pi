import assert from "node:assert/strict";
import { test } from "node:test";
import { expectedEditHash } from "../src/edit-proof.ts";
import { ToolTrace } from "../src/provenance.ts";
import { changeOrigin, type FileChange } from "../src/types.ts";
import { sha256 } from "../src/util.ts";

const edit = (oldText: string, newText: string) => ({ oldText, newText });

test("exact edits use the original text, preserve BOM and line endings, and allow adjacent ranges", () => {
  for (const ending of ["\n", "\r\n"]) {
    const before = Buffer.from(`\ufeffone${ending}two${ending}three`);
    const edits = [edit("three", ""), edit("one\ntwo\n", "three\r\nfour\r\n")];
    const after = `\ufeffthree${ending}four${ending}`;
    assert.equal(expectedEditHash(before, edits, before.length), sha256(after));
  }
  assert.equal(expectedEditHash(Buffer.from("abc"), [edit("b", "\ud83d\ude00\r\n")], 7), sha256("a\ud83d\ude00\nc"));
  assert.equal(expectedEditHash(Buffer.from("abc"), [edit("abc", "")], 3), sha256(""));
});

test("unsupported, uncertain and fuzzy edits never supply a hash", () => {
  for (const edits of [undefined, null, {}, "[]", [], [null], [{}], [{ oldText: "a" }], [edit("", "b")],
    [edit("a", "a")], [edit("a", "x"), edit("x", "y")], [edit("ab", "x"), edit("bc", "y")],
    [edit("a", "\0")], [edit("a", "\ud800")], [edit("a", "x\ny\r\n")], [edit("a", "x\r")]]) {
    assert.equal(expectedEditHash(Buffer.from("abc"), edits, 100), undefined);
  }
  for (const [before, oldText] of [["aaa", "aa"], ["ab ab", "ab"], ["a\nb", "a  \nb"], ["\u201ca\u201d", "\"a\""],
    ["a\r\nb\n", "a"], ["a\rb", "a"], ["a\0b", "a"], ["\ufeffa", "\ufeffa"]]) {
    assert.equal(expectedEditHash(Buffer.from(before), [edit(oldText, "z")], 100), undefined, JSON.stringify(before));
  }
  assert.equal(expectedEditHash(Buffer.from([97, 0xff]), [edit("a", "b")], 100), undefined);
});

test("edit proof budgets count input and final encoded bytes and cap repeated searches", () => {
  const before = Buffer.from("a\r\nb");
  const edits = [edit("a", "\u00e9\n"), edit("b", "")];
  assert.equal(expectedEditHash(before, edits, 6), sha256("\u00e9\r\n\r\n"));
  assert.equal(expectedEditHash(before, edits, 5), undefined);
  assert.equal(expectedEditHash(before, [edit("a", "")], 3), undefined);
  assert.equal(expectedEditHash(before, [edit("a", "x".repeat(10000))], 100), undefined);
  const many = Array.from({ length: 1000 }, (_, i) => edit(`[${i}]`, "x"));
  assert.equal(expectedEditHash(Buffer.from(many.map(e => e.oldText).join("")), many, 10000), undefined);
});

function sample(text: string) {
  return { type: "file" as const, content: { sha256: sha256(text), size: Buffer.byteLength(text) } };
}

function classify(trace: ToolTrace, after: string): FileChange {
  const file: FileChange = { path: "f", before: sample("A").content, after: sample(after).content,
    beforeSource: "snapshot", beforeType: "file", afterType: "file", binary: false };
  trace.classify(file.path, file);
  return file;
}

test("start snapshots only the predicted hash, not the edit input or mutable call", () => {
  const trace = new ToolTrace();
  const call = { tool: "edit" as const, id: "one", expectedHash: sha256("B"),
    get edits(): never { throw new Error("trace must not read the input"); } };
  trace.start("f", call, sample("A"));
  call.expectedHash = sha256("other");
  trace.finish("f", { tool: "edit", id: "one" }, sample("B"));
  const file = classify(trace, "B");
  assert.equal(changeOrigin(file), "tool-matched");
  assert.equal(file.proofVersion, 2);
  delete file.proofVersion;
  assert.equal(changeOrigin(file), "unknown");
  file.tool = "write";
  assert.equal(changeOrigin(file), "tool-matched");
  delete file.origin;
  assert.equal(changeOrigin(file), "unknown");
});

for (const tool of ["write", "edit"] as const) {
  test(`${tool}: unverified bytes are unknown, mismatches and discontinuities stay mixed`, () => {
    const chain = (expectedHash: string | undefined, nextBefore: string) => {
      const trace = new ToolTrace();
      const first = { tool, id: "first" };
      trace.start("f", { ...first, expectedHash }, sample("A"));
      trace.finish("f", first, sample("B"));
      const next = { tool: "write" as const, id: "next" };
      trace.start("f", { ...next, expectedHash: sha256("D") }, sample(nextBefore));
      trace.finish("f", next, sample("D"));
      return changeOrigin(classify(trace, "D"));
    };
    assert.equal(chain(undefined, "B"), "unknown");
    assert.equal(chain(undefined, "C"), "mixed");
    assert.equal(chain(sha256("other"), "B"), "mixed");
    assert.equal(chain(sha256("B"), "B"), "tool-matched");
  });
}
