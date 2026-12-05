import type { Paragraph, TextRenderer } from "../apiReference/richText";

/**
 * Schema comments are plain text with code spans, paragraphs, and flat `- `
 * lists (such as the `Indexes:` notes a table keeps). Each block renders
 * through the page's glossary-aware text renderer, so a term links once per
 * page, at its first mention.
 */
export type DocBlock =
  | { readonly kind: "paragraph"; readonly text: Paragraph }
  | { readonly kind: "list"; readonly items: readonly Paragraph[] };

export type DocText = readonly DocBlock[];

function inline(render: TextRenderer, text: string): Paragraph {
  return render(text).flat();
}

/**
 * One blank-line-separated chunk: prose, then list items. An indented line
 * continues the item above it; an unindented one ends the list and starts
 * prose again, as the generator's `Columns:` parser reads it.
 */
function chunkBlocks(
  render: TextRenderer,
  lines: readonly string[],
): DocBlock[] {
  const firstItem = lines.findIndex((line) => line.startsWith("- "));
  if (firstItem === -1) {
    return [{ kind: "paragraph", text: inline(render, lines.join(" ")) }];
  }
  const blocks: DocBlock[] = [];
  if (firstItem > 0) {
    blocks.push({
      kind: "paragraph",
      text: inline(render, lines.slice(0, firstItem).join(" ")),
    });
  }
  const items: string[] = [];
  let end = firstItem;
  for (const line of lines.slice(firstItem)) {
    if (line.startsWith("- ")) items.push(line.slice(2));
    else if (/^\s+\S/.test(line)) items[items.length - 1] += ` ${line.trim()}`;
    else break;
    end += 1;
  }
  blocks.push({
    kind: "list",
    items: items.map((item) => inline(render, item)),
  });
  return end < lines.length
    ? [...blocks, ...chunkBlocks(render, lines.slice(end))]
    : blocks;
}

export function docText(
  render: TextRenderer,
  text: string | null | undefined,
): DocText {
  if (text === null || text === undefined) return [];
  return text
    .split(/\n\s*\n/)
    .map((chunk) => chunk.split("\n").filter((line) => line.trim() !== ""))
    .filter((lines) => lines.length > 0)
    .flatMap((lines) => chunkBlocks(render, lines));
}

const abbreviation = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|cf)\.$/i;

/** The first sentence of a description, for index rows. */
export function summarySentence(text: string): string {
  const firstParagraph = (text.split(/\n\s*\n/)[0] ?? "")
    .replace(/\s*\n\s*/g, " ")
    .trim();
  // A sentence ends outside code spans, before a capital, parenthesis, code
  // span, or the end, and not on an abbreviation such as "e.g.".
  let inCode = false;
  for (let index = 0; index < firstParagraph.length; index += 1) {
    const char = firstParagraph[index] ?? "";
    if (char === "`") inCode = !inCode;
    const sentence = firstParagraph.slice(0, index + 1);
    if (
      !inCode &&
      ".!?".includes(char) &&
      /^(?:\s+[A-Z(`]|$)/.test(firstParagraph.slice(index + 1)) &&
      !abbreviation.test(sentence)
    ) {
      return sentence;
    }
  }
  return firstParagraph;
}
