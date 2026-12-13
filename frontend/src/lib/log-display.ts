export const MAX_LOG_DISPLAY_CHARS = 200_000;

/**
 * Truncate a log for inline display, keeping the TAIL (issue #590).
 * Terraform failures sit at the end of large plans and chatty provider
 * output, so head-keeping drops the Error block exactly when it matters.
 * Returns the log unchanged when it fits.
 */
export function truncateLogForDisplay(log: string, maxChars: number = MAX_LOG_DISPLAY_CHARS): string {
  if (log.length <= maxChars) return log;
  let start = Math.max(0, log.length - Math.max(0, Math.trunc(maxChars)));
  // Never start the visible tail on the second half of a UTF-16 pair.
  if (log.charCodeAt(start) >= 0xdc00 && log.charCodeAt(start) <= 0xdfff) start++;
  return `… (truncated, showing last ${(log.length - start).toLocaleString("en-US")} of ${log.length.toLocaleString("en-US")} chars — download full log)\n${log.slice(start)}`;
}

/**
 * Count real line starts in the appended suffix. A partial line delivered
 * in multiple events still contributes one line, including its terminator.
 */
export function appendedLogLines(text: string, from: number): number {
  if (from >= text.length) return 0;
  let count = from === 0 || text[from - 1] === "\n" ? 1 : 0;
  for (let i = text.indexOf("\n", from); i !== -1 && i + 1 < text.length; i = text.indexOf("\n", i + 1)) {
    count++;
  }
  return count;
}

/** Literal case-insensitive non-overlapping matches. Search the original
 * text, since case folding can shift UTF-16 offsets before a match. */
export function logMatchOffsets(text: string, query: string): readonly number[] {
  if (query === "") return [];
  const matches: number[] = [];
  const literal = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "giu");
  while (literal.test(text)) matches.push(literal.lastIndex - query.length);
  return matches;
}
