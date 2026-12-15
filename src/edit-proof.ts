import { isUtf8 } from "node:buffer";
import { sha256 } from "./util.ts";

// Bound repeated uniqueness searches even when the capture limit is raised.
const MAX_EDITS = 128;
const MAX_SCAN_BYTES = 64 * 1024 * 1024;

type Ending = "\n" | "\r\n";

function lineEnding(text: string): Ending | undefined {
  if (!text.includes("\r")) return "\n";
  if (/\r(?!\n)|(?<!\r)\n/.test(text)) return undefined;
  return "\r\n";
}

function inFileStyle(text: unknown, ending: Ending, remaining: number): string | undefined {
  // CRLF to LF can at most halve the number of code units. Reject oversized
  // inputs before scanning them, and never encode unpaired surrogates as U+FFFD.
  if (typeof text !== "string" || text.length > 2 * remaining || /[\0\ud800-\udfff]/u.test(text)) return undefined;
  const from = lineEnding(text);
  if (!from) return undefined;
  return from === ending ? text : text.replace(/\r?\n/g, ending);
}

/** Predict only exact edits against the original bytes, never a fuzzy match or a replay. */
export function expectedEditHash(before: Buffer, edits: unknown, maxBytes: number): string | undefined {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || !Array.isArray(edits) || !edits.length || edits.length > MAX_EDITS) return undefined;
  const limit = Math.min(maxBytes, MAX_SCAN_BYTES);
  if (!before.length || before.length > limit || before.length * edits.length > MAX_SCAN_BYTES || !isUtf8(before) || before.includes(0)) return undefined;

  const source = before.toString("utf8");
  const ending = lineEnding(source);
  if (!ending) return undefined;
  // Leave the BOM in the output but outside the searchable text.
  const offset = source.startsWith("\ufeff") ? 1 : 0;
  const ranges: { start: number; end: number; text: string }[] = [];
  let removed = 0, added = 0;
  for (const edit of edits) {
    if (!edit || typeof edit !== "object" || Array.isArray(edit)) return undefined;
    const oldText = inFileStyle(edit.oldText, ending, before.length - removed);
    const newText = inFileStyle(edit.newText, ending, limit - added);
    if (!oldText || newText === undefined) return undefined;
    removed += Buffer.byteLength(oldText);
    added += Buffer.byteLength(newText);
    if (removed > before.length || added > limit) return undefined;
    const start = source.indexOf(oldText, offset);
    if (start < 0 || source.indexOf(oldText, start + 1) !== -1) return undefined;
    ranges.push({ start, end: start + oldText.length, text: newText });
  }
  if (before.length - removed + added > limit) return undefined;

  const parts: string[] = [];
  let cursor = 0;
  for (const range of ranges.sort((a, b) => a.start - b.start)) {
    if (range.start < cursor) return undefined;
    parts.push(source.slice(cursor, range.start), range.text);
    cursor = range.end;
  }
  parts.push(source.slice(cursor));
  const result = parts.join("");
  return result === source ? undefined : sha256(result);
}
