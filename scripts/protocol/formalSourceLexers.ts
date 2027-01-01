export interface LexedSource {
  /** Comments removed, string literals preserved. */
  readonly withoutComments: string;
  /** Comments removed and string/template literal contents emptied. */
  readonly withoutCommentsAndStrings: string;
}

function scanQuotedString(source: string, start: number): number {
  const quote = source[start];
  let index = start + 1;
  while (index < source.length && source[index] !== quote) {
    index += source[index] === "\\" ? 2 : 1;
  }
  return index + 1;
}

/** Position just past a found delimiter, or the source end when it is unterminated. */
function indexOrEnd(
  source: string,
  found: number,
  delimiterLength = 0,
): number {
  return found === -1 ? source.length : found + delimiterLength;
}

function scanRustBlockComment(source: string, start: number): number {
  let index = start + 2;
  let depth = 1;
  while (index < source.length && depth > 0) {
    const pair = source.slice(index, index + 2);
    if (pair === "/*") {
      depth += 1;
      index += 2;
    } else if (pair === "*/") {
      depth -= 1;
      index += 2;
    } else {
      index += 1;
    }
  }
  return index;
}

function scanRustCharLiteral(source: string, start: number): number | null {
  const next = source[start + 1];
  if (next === undefined || next === "'") {
    return null;
  }
  if (next === "\\") {
    let index = start + 2;
    if (index < source.length) {
      index += 1;
    }
    while (
      index < source.length &&
      source[index] !== "'" &&
      source[index] !== "\n"
    ) {
      index += 1;
    }
    return source[index] === "'" ? index + 1 : null;
  }
  return source[start + 2] === "'" ? start + 3 : null;
}

interface LexedToken {
  readonly nextIndex: number;
  readonly withoutComments: string;
  readonly withoutCommentsAndStrings: string;
}

function scanLexToken(
  source: string,
  index: number,
  style: "ts" | "rust",
): LexedToken {
  const pair = source.slice(index, index + 2);
  const character = source[index] ?? "";
  if (pair === "//") {
    return {
      nextIndex: indexOrEnd(source, source.indexOf("\n", index)),
      withoutComments: "",
      withoutCommentsAndStrings: "",
    };
  }
  if (pair === "/*") {
    return {
      nextIndex:
        style === "rust"
          ? scanRustBlockComment(source, index)
          : indexOrEnd(source, source.indexOf("*/", index + 2), 2),
      withoutComments: " ",
      withoutCommentsAndStrings: " ",
    };
  }
  if (
    character === '"' ||
    (style === "ts" && (character === "'" || character === "`"))
  ) {
    const end = Math.min(scanQuotedString(source, index), source.length);
    return {
      nextIndex: end,
      withoutComments: source.slice(index, end),
      withoutCommentsAndStrings: `${character}${character}`,
    };
  }
  if (style === "rust" && character === "'") {
    const charEnd = scanRustCharLiteral(source, index);
    if (charEnd !== null) {
      return {
        nextIndex: charEnd,
        withoutComments: source.slice(index, charEnd),
        withoutCommentsAndStrings: "''",
      };
    }
  }
  return {
    nextIndex: index + 1,
    withoutComments: character,
    withoutCommentsAndStrings: character,
  };
}

function lexSource(source: string, style: "ts" | "rust"): LexedSource {
  let withoutComments = "";
  let withoutCommentsAndStrings = "";
  let index = 0;
  while (index < source.length) {
    const token = scanLexToken(source, index, style);
    withoutComments += token.withoutComments;
    withoutCommentsAndStrings += token.withoutCommentsAndStrings;
    index = token.nextIndex;
  }
  return { withoutComments, withoutCommentsAndStrings };
}

/**
 * Strip comments so a seam surviving only in commentary does not count as
 * code; strings are preserved in one projection (wire-tag contracts live in
 * quoted literals) and emptied in the other (identifier seams must be code).
 * The scan is lexical rather than a full parse; that is enough to keep
 * matches honest.
 */
export function lexTsSource(source: string): LexedSource {
  return lexSource(source, "ts");
}

export function lexRustSource(source: string): LexedSource {
  return lexSource(source, "rust");
}

export function lexProductionSource(
  path: string,
  content: string,
): LexedSource {
  return path.endsWith(".rs") ? lexRustSource(content) : lexTsSource(content);
}
