import assert from "node:assert/strict";
import { existsSync, promises as fs, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { DIFF_LIMITS, MAX_PATCH_LINES, fileLabel, renderFilePatch, summarizeTurn, type TurnDiff } from "../src/diff.ts";
import { GitRunner } from "../src/git.ts";
import { Store } from "../src/store.ts";
import type { Content, FileChange, ProjectTurn } from "../src/types.ts";
import { confirmAction, notify, selectChoice, setStatus, showPatch, type CtxLike, type UILike, type ViewerComponent, type ViewerWidths } from "../src/ui.ts";

type Controls = Parameters<Parameters<UILike["custom"]>[0]>;
const stripStyle = (s: string): string => s.replace(/\x1b\[[\d;:]*m/g, "");
const unsafe = /[\x00-\x1f\x7f-\x9f\u2028-\u202e\u2066-\u2069]/u;
const attackText = "\x1b[999m\x1b[2J\x1b]52;c;test\x07\x1b_pi:x\x1b\\\x9b31m\r\b\u202e";
const testTheme = {
  fg(color: "accent" | "muted" | "dim" | "success" | "error", s: string) {
    const code = { accent: 36, muted: 37, dim: 2, success: 32, error: 31 }[color];
    return `\x1b[${code}m${s}\x1b[0m`;
  },
  bold(s: string) { return `\x1b[1m${s}\x1b[0m`; },
};

function screen(theme: Controls[1] = testTheme, keys: Controls[2] = {}) {
  let viewer: ViewerComponent | undefined, paints = 0, closes = 0;
  const tui = { terminal: { rows: 24 }, requestRender() { paints++; } };
  const ctx: CtxLike = {
    cwd: os.tmpdir(), mode: "tui", hasUI: true,
    ui: {
      notify() {}, setStatus() {}, async select() { return undefined; }, async confirm() { return true; },
      async custom(factory) { viewer = factory(tui, theme, keys, () => { closes++; }); return undefined; },
    },
  };
  // Render AFTER custom() returns, as the host does: no assertion or component exception can be swallowed by an opener.
  return { ctx, tui, component() { assert.ok(viewer); return viewer; }, paints: () => paints, closes: () => closes };
}

// Discover installed code without launching pi, accessing a session or fetching/installing anything.
function testHost(): { tui: string; themeDir?: string } | undefined {
  const roots = new Set<string>();
  if (process.env.PI_TEST_HOST_ROOT) roots.add(path.resolve(process.env.PI_TEST_HOST_ROOT));
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const bin = path.join(dir, process.platform === "win32" ? "pi.cmd" : "pi");
    if (!existsSync(bin)) continue;
    let parent = path.dirname(realpathSync(bin));
    for (let n = 0; n < 4; n++, parent = path.dirname(parent)) {
      if (existsSync(path.join(parent, "dist", "index.js")) && existsSync(path.join(parent, "docs", "tui.md"))) { roots.add(parent); break; }
    }
  }
  for (const root of roots) {
    const req = createRequire(path.join(root, "package.json"));
    let tui: string;
    try { tui = req.resolve("@earendil-works/pi-tui"); } catch { continue; }
    const themeDir = path.join(root, "dist", "modes", "interactive", "theme");
    return { tui, themeDir: existsSync(path.join(themeDir, "dark.json")) ? themeDir : undefined };
  }
  try { return { tui: createRequire(import.meta.url).resolve("@earendil-works/pi-tui") }; } catch { /* standalone */ }
  assert.ok(!process.env.PI_TEST_HOST_ROOT, "Cannot resolve pi-tui from PI_TEST_HOST_ROOT");
  return undefined;
}

test("render with installed pi-tui: every styled row fits, including on resize, and only the theme supplies SGR", async (t) => {
  const host = testHost();
  if (!host) { t.skip("optional host pi-tui not installed"); return; }
  const widths: ViewerWidths = await import(pathToFileURL(host.tui).href);
  const theme: typeof testTheme = host.themeDir
    ? (await import(pathToFileURL(path.join(host.themeDir, "theme.js")).href)).loadThemeFromPath(path.join(host.themeDir, "dark.json"), "truecolor")
    : testTheme;
  const h = screen(theme);
  const text = ["+green", "-red", "@@ hunk @@", "+++ b/路径", " 中文\t👩‍💻 e\u0301 🇨🇳 1️⃣", "─🚀".repeat(50), attackText, "last"];
  await showPatch(h.ctx, `标题 👩‍💻\t${attackText}`, `file\n${attackText}`, text, widths);
  const viewer = h.component();
  const wide = viewer.render(120);
  assert.ok(wide.some((s) => s.includes(theme.fg("success", "+green"))));
  assert.ok(wide.some((s) => s.includes(theme.fg("error", "-red"))));
  assert.ok(wide.some((s) => stripStyle(s).includes("中文   👩‍💻 e\u0301 🇨🇳 1️⃣")));
  for (const w of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 17, 26, 47, 80, 120, 2, 1, 38]) {
    const rows = viewer.render(w);
    if (w === 0) assert.deepEqual(rows, [""]);
    else assert.ok(rows.length >= 4, `lost frame at width ${w}`);
    for (const row of rows) {
      assert.ok(widths.visibleWidth(row) <= w, `width ${w}: ${JSON.stringify(row)}`);
      assert.doesNotMatch(stripStyle(row), unsafe);
      assert.ok(!row.includes("\x1b[999m"), "an untrusted SGR was executed");
    }
  }
  h.tui.terminal.rows = 7;
  viewer.render(20);
  viewer.handleInput("G");
  assert.ok(viewer.render(20).some((s) => stripStyle(s).includes("last")));
  viewer.handleInput("g");
  viewer.invalidate();
  assert.ok(viewer.render(20).some((s) => stripStyle(s).includes("+green")));
  assert.equal(h.paints(), 2);
  viewer.handleInput("q");
  assert.equal(h.closes(), 1);
});

test("standalone viewer renders and closes; broken component hooks degrade inside render/input", async () => {
  const h = screen({ fg() { throw Error("no color"); }, bold: (s) => `\x1b]0;bad\x07${s}` }, { matches() { throw Error("no binding"); } });
  await showPatch(h.ctx, "title", "subtitle", ["+sentinel", attackText, "\t中🚀"]);
  assert.ok(h.component().render(30).some((s) => s.includes("sentinel")));
  assert.doesNotMatch(h.component().render(30).map(stripStyle).join(""), unsafe);
  h.component().handleInput("j"); h.component().handleInput("q");
  assert.equal(h.closes(), 1);
  const broken: ViewerWidths = { wrapTextWithAnsi: (s) => [s], visibleWidth: (s) => s.length, truncateToWidth: (s) => s };
  await showPatch(h.ctx, "test", "test", ["+sentinel", "xxxxxxxxxxxxxxxx"], broken);
  const unstyled = h.component().render(30);
  assert.ok(unstyled.some((row) => row.includes("+sentinel")), "a broken color hook mustn't discard body text");
  assert.doesNotMatch(unstyled.join(""), unsafe);
  assert.ok(h.component().render(2).every((s) => stripStyle(s).length <= 2));
  await showPatch(h.ctx, "test", "test", ["sentinel"], { ...broken, wrapTextWithAnsi() { throw Error("bad wrap"); } });
  assert.deepEqual(h.component().render(3), ["Dif"]);
  let warning = "";
  h.ctx.ui.notify = (s) => { warning = s; };
  h.ctx.ui.custom = async () => { throw Error("control unavailable"); };
  await showPatch(h.ctx, "", "", [], broken);
  assert.match(warning, /control unavailable/);
  h.ctx.ui.custom = async (factory) => { factory(h.tui, {}, {}, () => {}); throw Error("after mount"); };
  await assert.rejects(showPatch(h.ctx, "", "", [], broken), /after mount/);
});

test("dialogs fail closed and escape terminal controls without confusing sanitized choices", async () => {
  const { ctx } = screen();
  for (const noUI of [{ mode: "tui", hasUI: false }, { mode: "print", hasUI: undefined }, { mode: "json", hasUI: false }]) {
    assert.equal(await confirmAction({ ...ctx, ...noUI }, "title", "body"), false);
  }
  ctx.ui.confirm = async () => { throw Error("no control"); };
  assert.equal(await confirmAction(ctx, "title", "body"), false);
  const seen: string[] = [];
  ctx.ui.confirm = async (title, body) => { seen.push(title, body); return true; };
  ctx.ui.select = async (title, opts) => { seen.push(title, ...opts); return opts[0]; };
  ctx.ui.setStatus = (_, s) => { seen.push(s!); }; ctx.ui.notify = (s) => { seen.push(s); };
  assert.ok(await confirmAction(ctx, attackText, attackText));
  assert.equal(await selectChoice(ctx, attackText, [attackText]), attackText);
  assert.equal(await selectChoice(ctx, "ambiguous", ["a\tb", "a   b"]), undefined);
  notify(ctx, attackText); setStatus(ctx, attackText);
  seen.forEach((s) => assert.doesNotMatch(s, unsafe));
});

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wsfp-viewer-test-"));
  const store = new Store(root, "test");
  t.after(async () => {
    try { await store.close(); }
    finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  await store.init();
  const calls: { operands: string[]; names: string[]; cap?: number }[] = [];
  class RecordingGit extends GitRunner {
    override async diffNoIndex(...[dir, args, opts]: Parameters<GitRunner["diffNoIndex"]>) {
      calls.push({ operands: args.slice(args.indexOf("--") + 1), names: await fs.readdir(dir), cap: opts?.maxBufferBytes });
      return super.diffNoIndex(dir, args, opts);
    }
  }
  return { store, git: new RecordingGit(8000), calls };
}
function change(before: Content, after: Content, name = "sub/file.txt"): FileChange {
  return { path: name, before, after, beforeType: "file", afterType: "file", beforeSource: "snapshot", binary: false };
}
function entry(file: FileChange): TurnDiff["files"][number] {
  return { project: ".", file, summary: { path: file.path, status: "modified", added: null, removed: null } };
}
function project(files: FileChange[], name = "."): ProjectTurn {
  const head = { ref: "main", sha: null };
  return { project: name, files, headBefore: head, headAfter: head, headMoved: false, commitsCreated: 0, commitsPushed: false, mergesInRange: 0,
    stagingChanged: false, indexBefore: null, indexBeforeFp: "", indexAfterFp: "", inProgressAfter: [], stashChanged: false, d0Paths: [], unavailablePaths: [] };
}

test("real no-index diff uses fixed operands, retains display headers and never rewrites hunk content", async (t) => {
  const { store, git, calls } = await fixture(t);
  const a = await store.putBlob(Buffer.from("-- body\n")), b = await store.putBlob(Buffer.from("++ body\n"));
  const name = "嵌套/../显示 file.txt";
  const file = change(a, b, name);
  assert.ok(fileLabel({ ...entry(change(a, b, "Makefile")), project: "" }, 0).startsWith("1. Makefile "), "rootFiles labels must stay relative");
  const lines = await renderFilePatch(store, git, entry(file));
  assert.deepEqual(lines.slice(0, 1), [`diff --git a/${name} b/${name}`]);
  for (const expected of [`--- a/${name}`, `+++ b/${name}`, "--- body", "+++ body"]) assert.ok(lines.includes(expected), expected);
  assert.deepEqual(calls[0], { operands: ["before", "after"], names: ["after", "before"], cap: DIFF_LIMITS.patchBytes });
  assert.ok((await renderFilePatch(store, git, entry(change(null, b)))).includes("--- /dev/null"));
  assert.ok((await renderFilePatch(store, git, entry(change(a, null)))).includes("+++ /dev/null"));
  const binary = await store.putBlob(Buffer.from([0, 255]));
  assert.ok((await renderFilePatch(store, git, entry(change(a, binary)))).includes("Binary files a/sub/file.txt and b/sub/file.txt differ"));
  const symlink = { ...change(null, await store.putBlob(Buffer.from(attackText)), attackText), afterType: "symlink" } as const;
  for (const s of [...await renderFilePatch(store, git, entry(symlink)), fileLabel(entry(symlink), 0)]) assert.doesNotMatch(s, unsafe);
});

test("patch limits apply before Git, in Git's output capture, and on the returned lines", async (t) => {
  const { store, git, calls } = await fixture(t);
  const ref = await store.putBlob(Buffer.alloc(DIFF_LIMITS.patchBytes + 100, 120));
  for (const side of [{ ...ref, size: DIFF_LIMITS.fileBytes + 1 }, { ...ref, size: 1 }, { ...ref, size: -1 }, await store.putBlob(Buffer.from("\n".repeat(DIFF_LIMITS.fileLines + 1)))]) {
    const result = await renderFilePatch(store, git, entry(change(null, side)));
    assert.equal(result.length, 1); assert.match(result[0], /无法生成差异|Could not generate diff/);
  }
  assert.equal(calls.length, 0);
  const over = await renderFilePatch(store, git, entry(change(null, ref)));
  assert.equal(calls[0].cap, DIFF_LIMITS.patchBytes);
  assert.equal(over.length, 1); assert.match(over[0], /maxBuffer|limit|预算/i);
  const many = await store.putBlob(Buffer.from("a\n".repeat(MAX_PATCH_LINES + 100)));
  const patch = await renderFilePatch(store, git, entry(change(null, many)));
  assert.equal(patch.length, MAX_PATCH_LINES); assert.match(patch.at(-1)!, /truncated|截断/i);
  assert.ok(Buffer.byteLength(patch.join("\n")) <= DIFF_LIMITS.patchBytes);
});

test("summary shares byte, line, and path budgets across projects, reporting unknown/skipped work", async (t) => {
  const { store, git, calls } = await fixture(t);
  for (const [data, count] of [
    [Buffer.alloc(DIFF_LIMITS.fileBytes, 120), Math.floor(DIFF_LIMITS.statBytes / DIFF_LIMITS.fileBytes)],
    [Buffer.alloc(DIFF_LIMITS.fileLines, 10), Math.floor(DIFF_LIMITS.statLines / DIFF_LIMITS.fileLines)],
  ] as const) {
    const file = change(null, await store.putBlob(data));
    const prev = calls.length;
    const diff = await summarizeTurn(store, git, { id: "t", prompt: "", projects: [project(Array<FileChange>(count).fill(file)), project([file], "two")] });
    assert.equal(calls.length - prev, count);
    assert.ok(calls.slice(prev).every((c) => c.cap === DIFF_LIMITS.numstatBytes));
    assert.ok(diff.files[0].summary.added! > 0);
    assert.equal(diff.files.at(-1)!.summary.added, null);
    assert.ok(diff.files.at(-1)!.summary.limited);
  }
  const link: FileChange = { ...change(null, null), afterType: "symlink" };
  const projects = [project(Array<FileChange>(DIFF_LIMITS.paths - 1).fill(link)), project([link, link, link], "two")];
  const diff = await summarizeTurn(store, git, { id: "t", prompt: "", projects });
  assert.equal(diff.files.length, DIFF_LIMITS.paths); assert.ok(diff.files.at(-1)!.summary.moreFiles);
  assert.match(fileLabel(diff.files.at(-1)!, 0), /omitted|省略/);
});
