const rustTooManyArgsAttrPattern =
  /(?:^|[^A-Za-z0-9_])(?:allow|expect)\s*\((?:[^()"]|"(?:\\.|[^"\\])*")*\bclippy::too_many_arguments\b(?:[^()"]|"(?:\\.|[^"\\])*")*\)/;

function skipLineComment(source: string, i: number): number {
  const nl = source.indexOf("\n", i + 2);
  return nl < 0 ? source.length : nl + 1;
}

function skipBlockComment(source: string, start: number): number {
  let depth = 1;
  let i = start + 2;
  while (i < source.length && depth > 0) {
    if (source[i] === "/" && source[i + 1] === "*") {
      depth += 1;
      i += 2;
    } else if (source[i] === "*" && source[i + 1] === "/") {
      depth -= 1;
      i += 2;
    } else {
      i += 1;
    }
  }
  return i;
}

function skipQuotedString(source: string, openQuote: number): number {
  let i = openQuote + 1;
  while (i < source.length) {
    if (source[i] === "\\") {
      i += 2;
    } else if (source[i] === '"') {
      return i + 1;
    } else {
      i += 1;
    }
  }
  return source.length;
}

function rawStringStart(source: string, i: number): number {
  const ch = source[i];
  const next = source[i + 1];
  if (ch === "r") return i + 1;
  if ((ch === "b" || ch === "c") && next === "r") return i + 2;
  return -1;
}

function skipRawString(source: string, i: number): number {
  const prev = i > 0 ? source[i - 1] : "";
  if (prev && /[A-Za-z0-9_]/.test(prev)) return -1;
  const hashStart = rawStringStart(source, i);
  if (hashStart < 0) return -1;
  let hashes = 0;
  while (source[hashStart + hashes] === "#") hashes += 1;
  if (source[hashStart + hashes] !== '"') return -1;
  const closing = `"${"#".repeat(hashes)}`;
  const end = source.indexOf(closing, hashStart + hashes + 1);
  return end < 0 ? source.length : end + closing.length;
}

function skipCharLiteral(source: string, i: number): number {
  if (source[i] !== "'") return -1;
  if (source[i + 1] === "\\") {
    const end = source.indexOf("'", i + 3);
    return end >= 0 && end <= i + 12 ? end + 1 : -1;
  }
  return source[i + 2] === "'" && source[i + 1] !== "\n" ? i + 3 : -1;
}

function skipRustComment(source: string, i: number): number {
  if (source[i] === "/" && source[i + 1] === "/") {
    return skipLineComment(source, i);
  }
  if (source[i] === "/" && source[i + 1] === "*") {
    return skipBlockComment(source, i);
  }
  return -1;
}

function skipRustLiteral(source: string, i: number): number {
  if (source[i] === '"') return skipQuotedString(source, i);
  const rawEnd = skipRawString(source, i);
  if (rawEnd >= 0) return rawEnd;
  return skipCharLiteral(source, i);
}

function skipRustTriviaOrLiteral(source: string, i: number): number {
  const commentEnd = skipRustComment(source, i);
  return commentEnd >= 0 ? commentEnd : skipRustLiteral(source, i);
}

function rustAttributeOpen(source: string, hashIndex: number): number {
  if (source[hashIndex + 1] === "[") return hashIndex + 1;
  if (source[hashIndex + 1] === "!" && source[hashIndex + 2] === "[") {
    return hashIndex + 2;
  }
  return -1;
}

function readRustAttributeBody(
  source: string,
  openBracket: number,
): { readonly body: string; readonly end: number } | null {
  let depth = 1;
  let i = openBracket + 1;
  let body = "";
  while (i < source.length) {
    const commentEnd = skipRustComment(source, i);
    if (commentEnd >= 0) {
      i = commentEnd;
      body += " ";
      continue;
    }
    const litEnd = skipRustLiteral(source, i);
    if (litEnd >= 0) {
      body += source.slice(i, litEnd);
      i = litEnd;
      continue;
    }
    const ch = source[i];
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return { body, end: i + 1 };
    }
    body += ch;
    i += 1;
  }
  return null;
}

/**
 * Counts Rust attributes (`#[...]`, `#![...]`, including `cfg_attr(...)`)
 * allowing or expecting `clippy::too_many_arguments`, ignoring comments and
 * string/char literals.
 */
export function countRustTooManyArguments(source: string): number {
  let count = 0;
  let i = 0;
  while (i < source.length) {
    const skipped = skipRustTriviaOrLiteral(source, i);
    if (skipped >= 0) {
      i = skipped;
      continue;
    }
    const open = source[i] === "#" ? rustAttributeOpen(source, i) : -1;
    if (open < 0) {
      i += 1;
      continue;
    }
    const attr = readRustAttributeBody(source, open);
    if (!attr) {
      i = open + 1;
      continue;
    }
    if (rustTooManyArgsAttrPattern.test(attr.body)) {
      count += 1;
    }
    i = attr.end;
  }
  return count;
}
