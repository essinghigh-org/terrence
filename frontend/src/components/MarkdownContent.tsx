import type { JSX, ReactNode } from "react";
import { Link } from "react-router-dom";
import { cn } from "@/lib/utils";

type MarkdownBlock =
  | Readonly<{ kind: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }>
  | Readonly<{ kind: "paragraph" | "quote" | "code"; text: string }>
  | Readonly<{ kind: "list"; ordered: boolean; items: readonly { text: string; children: string[] }[] }>
  | Readonly<{ kind: "table"; headers: string[]; rows: string[][] }>;

export const MARKDOWN_PARSER_LIMITS = Object.freeze({
  maxSourceCharacters: 1_000_000,
  maxLines: 50_000,
  maxBlocks: 10_000,
});

export class MarkdownParseError extends Error {
  public readonly code: "input-too-large" | "output-too-large";

  constructor(code: "input-too-large" | "output-too-large", message: string) {
    super(message);
    this.name = "MarkdownParseError";
    this.code = code;
  }
}

function semanticKeys<T>(values: readonly T[], identity: (value: T) => string): string[] {
  const occurrences = new Map<string, number>();
  return values.map((value): string => {
    const base = identity(value);
    const occurrence = occurrences.get(base) ?? 0;
    occurrences.set(base, occurrence + 1);
    return `${base}:${occurrence}`;
  });
}

function markdownBlockIdentity(block: MarkdownBlock): string {
  return JSON.stringify(block);
}

// Parse against a fixed base so relative doc links work during server renders.
// Let the browser's scheme parser handle embedded whitespace and mixed case.
const DOC_BASE = "https://terrence.invalid";

function markdownUrl(href: string): URL | undefined {
  try {
    const url = new URL(href, DOC_BASE);
    return ["http:", "https:", "mailto:"].includes(url.protocol) ? url : undefined;
  } catch {
    return undefined;
  }
}

type LinkRoute = (href: string) => string | undefined;

function renderLink(href: string, text: string, key: string | undefined, linkRoute?: LinkRoute): ReactNode {
  const url = markdownUrl(href);
  if (url === undefined) return text;
  const route = linkRoute?.(href);
  const className = "text-primary underline underline-offset-2";
  if (route !== undefined) {
    return (
      <Link key={key} to={route} className={className}>
        {text}
      </Link>
    );
  }
  const external = url.protocol !== "mailto:" && url.origin !== DOC_BASE;
  return (
    <a
      key={key}
      href={href}
      className={className}
      target={external ? "_blank" : undefined}
      rel={external ? "noreferrer" : undefined}
    >
      {text}
    </a>
  );
}

export function inlineMarkdown(text: string, linkRoute?: LinkRoute): ReactNode {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|~~[^~]+~~|\[[^\]]+\]\([^\)]+\))/g);
  const partKeys = semanticKeys(parts, (part): string => `inline:${part}`);
  return parts.map((part: string, partIndex: number): ReactNode => {
    const key = partKeys[partIndex];
    if (part.startsWith("`") && part.endsWith("`")) {
      return (
        <code key={key} className="rounded bg-muted px-1.5 py-0.5 font-mono text-[0.85em]">
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith("**") && part.endsWith("**")) return <strong key={key}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("*") && part.endsWith("*")) return <em key={key}>{part.slice(1, -1)}</em>;
    if (part.startsWith("~~") && part.endsWith("~~")) return <del key={key}>{part.slice(2, -2)}</del>;
    const link = /^\[([^\]]+)\]\(([^\)]+)\)$/.exec(part);
    if (link !== null) {
      return renderLink((link[2] ?? "").trim(), link[1] ?? "", key, linkRoute);
    }
    return part;
  });
}

function isTableSeparator(line: string): boolean {
  return /^\s*\|?(\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$/.test(line);
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((cell): string => cell.trim());
}

function readHeading(line: string): { level: 1 | 2 | 3 | 4 | 5 | 6; text: string } | null {
  const heading = /^(#{1,6})\s+(.+)$/.exec(line);
  if (heading === null) return null;
  // SAFETY: the markdown heading level is capped at 6 by the parsing regex above.
  return { level: (heading[1] ?? "").length as 1 | 2 | 3 | 4 | 5 | 6, text: heading[2] ?? "" };
}

function isTableStart(line: string, nextLine: string | undefined): boolean {
  return line.trim().startsWith("|") && isTableSeparator(nextLine ?? "");
}

function readCodeBlock(lines: readonly string[], startIndex: number): { text: string; nextIndex: number } {
  const code: string[] = [];
  let index = startIndex;
  while (index < lines.length) {
    const current = lines[index] ?? "";
    if (current.trim().startsWith("```")) break;
    code.push(current);
    index += 1;
  }
  if (index < lines.length) index += 1;
  return { text: code.join("\n"), nextIndex: index };
}

function readTableRows(lines: readonly string[], startIndex: number): { rows: string[][]; nextIndex: number } {
  const rows: string[][] = [];
  let index = startIndex;
  while (index < lines.length) {
    const current = lines[index] ?? "";
    if (!current.trim().startsWith("|")) break;
    rows.push(splitTableRow(current));
    index += 1;
  }
  return { rows, nextIndex: index };
}

function readListBlock(
  lines: readonly string[],
  startIndex: number,
): { ordered: boolean; items: { text: string; children: string[] }[]; nextIndex: number } {
  const firstLine = lines[startIndex] ?? "";
  const ordered = /^\s*\d+\.\s+/.test(firstLine);
  const firstItem = /^(\s*)(?:[-*+]|\d+\.)\s+(.*)$/.exec(firstLine);
  const baseIndent = (firstItem?.[1] ?? "").length;
  const items: { text: string; children: string[] }[] = [];
  let index = startIndex;
  while (index < lines.length) {
    const current = lines[index] ?? "";
    const itemMatch = /^(\s*)(?:[-*+]|\d+\.)\s+(.*)$/.exec(current);
    if (itemMatch === null) break;
    const indent = (itemMatch[1] ?? "").length;
    if (indent > baseIndent) {
      // A deeper-indented line continues the previous item as a nested list.
      if (items.length > 0) {
        items[items.length - 1]?.children.push(itemMatch[2] ?? "");
        index += 1;
        continue;
      }
      break;
    }
    if (indent < baseIndent) break;
    items.push({ text: itemMatch[2] ?? "", children: [] });
    index += 1;
  }
  return { ordered, items, nextIndex: index };
}

function readQuoteBlock(lines: readonly string[], startIndex: number): { text: string; nextIndex: number } {
  const quote: string[] = [];
  let index = startIndex;
  while (index < lines.length) {
    const current = lines[index] ?? "";
    if (!current.startsWith("> ")) break;
    quote.push(current.slice(2));
    index += 1;
  }
  return { text: quote.join(" "), nextIndex: index };
}

function readParagraph(lines: readonly string[], startIndex: number): { text: string; nextIndex: number } {
  const paragraph: string[] = [];
  let index = startIndex;
  while (index < lines.length) {
    const current = lines[index] ?? "";
    if (
      current.trim() === "" ||
      current.trim().startsWith("```") ||
      /^(#{1,6})\s+.+$/.test(current) ||
      /^\s*(?:[-*+]|\d+\.)\s+/.test(current) ||
      current.startsWith("> ") ||
      (current.trim().startsWith("|") && isTableSeparator(lines[index + 1] ?? ""))
    )
      break;
    paragraph.push(current);
    index += 1;
  }
  return { text: paragraph.join(" "), nextIndex: index };
}

export function parseMarkdown(markdown: string): MarkdownBlock[] {
  if (markdown.length > MARKDOWN_PARSER_LIMITS.maxSourceCharacters) {
    throw new MarkdownParseError(
      "input-too-large",
      `Markdown input exceeds ${MARKDOWN_PARSER_LIMITS.maxSourceCharacters} characters`,
    );
  }
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  if (lines.length > MARKDOWN_PARSER_LIMITS.maxLines) {
    throw new MarkdownParseError("input-too-large", `Markdown input exceeds ${MARKDOWN_PARSER_LIMITS.maxLines} lines`);
  }
  const blocks: MarkdownBlock[] = [];
  for (let index = 0; index < lines.length; ) {
    if (blocks.length >= MARKDOWN_PARSER_LIMITS.maxBlocks) {
      throw new MarkdownParseError(
        "output-too-large",
        `Markdown output exceeds ${MARKDOWN_PARSER_LIMITS.maxBlocks} blocks`,
      );
    }
    const line = lines[index] ?? "";
    if (line.trim() === "") {
      index += 1;
      continue;
    }
    if (line.trim().startsWith("```")) {
      const code = readCodeBlock(lines, index + 1);
      blocks.push({ kind: "code", text: code.text });
      index = code.nextIndex;
      continue;
    }
    const heading = readHeading(line);
    if (heading !== null) {
      blocks.push({ kind: "heading", level: heading.level, text: heading.text });
      index += 1;
      continue;
    }
    if (isTableStart(line, lines[index + 1])) {
      const headers = splitTableRow(line);
      const table = readTableRows(lines, index + 2); // header row + separator row
      blocks.push({ kind: "table", headers, rows: table.rows });
      index = table.nextIndex;
      continue;
    }
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
      const list = readListBlock(lines, index);
      blocks.push({ kind: "list", ordered: list.ordered, items: list.items });
      index = list.nextIndex;
      continue;
    }
    if (line.startsWith("> ")) {
      const quote = readQuoteBlock(lines, index);
      blocks.push({ kind: "quote", text: quote.text });
      index = quote.nextIndex;
      continue;
    }
    const paragraph = readParagraph(lines, index);
    blocks.push({ kind: "paragraph", text: paragraph.text });
    index = paragraph.nextIndex;
  }
  return blocks;
}

function renderListItems(
  items: readonly { text: string; children: string[] }[],
  ordered: boolean,
  inline: (text: string) => ReactNode,
): JSX.Element[] {
  const itemKeys = semanticKeys(items, (item): string => JSON.stringify(item));
  return items.map((item, itemIndex): JSX.Element => {
    const childKeys = semanticKeys(item.children, (child): string => `child:${child}`);
    return (
      <li key={itemKeys[itemIndex]}>
        {inline(item.text)}
        {item.children.length > 0 &&
          (ordered ? (
            <ol className="mt-1 list-decimal space-y-1 pl-5">
              {item.children.map(
                (child, childIndex): JSX.Element => (
                  <li key={childKeys[childIndex]}>{inline(child)}</li>
                ),
              )}
            </ol>
          ) : (
            <ul className="mt-1 list-disc space-y-1 pl-5">
              {item.children.map(
                (child, childIndex): JSX.Element => (
                  <li key={childKeys[childIndex]}>{inline(child)}</li>
                ),
              )}
            </ul>
          ))}
      </li>
    );
  });
}

export function markdownBlocks(markdown: string): readonly MarkdownBlock[] {
  try {
    return parseMarkdown(markdown);
  } catch (error: unknown) {
    if (!(error instanceof MarkdownParseError)) throw error;
    return [{ kind: "paragraph", text: "This document is too large to display." }];
  }
}

// Give keyboard users a way to pan long lines without making every snippet
// and table a tab stop. React disconnects the observer when the block leaves.
function focusOverflow(node: HTMLElement | null): (() => void) | undefined {
  if (node === null || typeof ResizeObserver === "undefined") return;
  const observer = new ResizeObserver((): void => {
    if (node.scrollWidth > node.clientWidth) node.tabIndex = 0;
    else node.removeAttribute("tabindex");
  });
  observer.observe(node);
  return (): void => {
    observer.disconnect();
  };
}

export function MarkdownContent({
  markdown,
  className,
  linkRoute,
  headingId,
  codeAction,
}: Readonly<{
  markdown: string | readonly MarkdownBlock[];
  className?: string;
  linkRoute?: LinkRoute;
  headingId?: (heading: string) => string;
  codeAction?: (text: string) => ReactNode;
}>): JSX.Element {
  const inline = (text: string): ReactNode => inlineMarkdown(text, linkRoute);
  const blocks = typeof markdown === "string" ? markdownBlocks(markdown) : markdown;
  const blockKeys = semanticKeys(blocks, markdownBlockIdentity);
  return (
    <div className={cn("space-y-4", className)}>
      {blocks.map((block, blockIndex): JSX.Element => {
        const key = blockKeys[blockIndex];
        if (block.kind === "heading") {
          const headingClassName = cn(
            "font-semibold tracking-tight",
            block.level === 1 ? "text-xl" : block.level === 2 ? "text-lg" : block.level === 3 ? "text-base" : "text-sm",
          );
          const Heading = `h${block.level}` as const;
          return (
            <Heading
              key={key}
              className={headingClassName}
              id={headingId?.(block.text)}
              tabIndex={headingId !== undefined ? -1 : undefined}
            >
              {inline(block.text)}
            </Heading>
          );
        }
        if (block.kind === "list") {
          return block.ordered ? (
            <ol key={key} className="list-decimal space-y-1 pl-5">
              {renderListItems(block.items, true, inline)}
            </ol>
          ) : (
            <ul key={key} className="list-disc space-y-1 pl-5">
              {renderListItems(block.items, false, inline)}
            </ul>
          );
        }
        if (block.kind === "table") {
          const headerKeys = semanticKeys(block.headers, (header): string => `header:${header}`);
          const rowKeys = semanticKeys(block.rows, (row): string => JSON.stringify(row));
          return (
            <div
              key={key}
              ref={focusOverflow}
              className="overflow-x-auto rounded-md border focus-visible:outline-2 focus-visible:outline-ring"
            >
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b bg-muted/50">
                    {block.headers.map(
                      (header, headerIndex): JSX.Element => (
                        <th key={headerKeys[headerIndex]} className="px-3 py-2 text-left font-semibold">
                          {inline(header)}
                        </th>
                      ),
                    )}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, rowIndex): JSX.Element => {
                    const cellKeys = semanticKeys(row, (cell): string => `cell:${cell}`);
                    return (
                      <tr key={rowKeys[rowIndex]} className="border-b last:border-b-0">
                        {row.map(
                          (cell, cellIndex): JSX.Element => (
                            <td key={cellKeys[cellIndex]} className="px-3 py-2 align-top text-muted-foreground">
                              {inline(cell)}
                            </td>
                          ),
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          );
        }
        if (block.kind === "code")
          return (
            <div key={key} className="flex items-start rounded-md bg-code-background text-code-foreground">
              <pre
                ref={focusOverflow}
                className="min-w-0 flex-1 overflow-x-auto rounded-md p-4 font-mono text-xs leading-5 focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-current"
              >
                <code>{block.text}</code>
              </pre>
              {codeAction?.(block.text)}
            </div>
          );
        if (block.kind === "quote")
          return (
            <blockquote key={key} className="border-l-2 border-primary/40 pl-4 italic text-muted-foreground">
              {inline(block.text)}
            </blockquote>
          );
        return <p key={key}>{inline(block.text)}</p>;
      })}
    </div>
  );
}
