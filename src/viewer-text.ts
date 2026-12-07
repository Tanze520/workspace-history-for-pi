/** Render untrusted terminal input as data. Keep grapheme components (notably ZWJ and variation selectors). */
export function terminalText(text: string, multiline = false): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, (ch) => {
    if (ch === "\t") return "   "; // pi-tui measures tabs as three columns; a real terminal need not.
    if (multiline && ch === "\n") return ch;
    const n = ch.charCodeAt(0);
    return n < 256 ? `\\x${n.toString(16).padStart(2, "0")}` : `\\u${n.toString(16)}`;
  });
}

/** Bound work *before* escaping control bytes or handing a long line to the grapheme wrapper. */
export function previewText(text: string, maxChars: number): string {
  const prefix = text.length > maxChars ? text.slice(0, maxChars - 1).replace(/[\ud800-\udbff]$/, "") + "…" : text;
  return terminalText(prefix);
}
