/**
 * Minimal Rust lexer and token cursor for reading declarative schema catalogs
 * (`TableDefinition` slices, `TABLE_GROUPS`, and migration registries) without
 * invoking `cargo`.
 */

export type TokenKind =
  | "doc"
  | "comment"
  | "string"
  | "char"
  | "ident"
  | "number"
  | "punct";

export interface Token {
  readonly kind: TokenKind;
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

const escapeMap: Readonly<Record<string, string>> = {
  '"': '"',
  "'": "'",
  "\\": "\\",
  n: "\n",
  r: "\r",
  t: "\t",
  "0": "\0",
};

function decodeHexEscape(
  text: string,
  index: number,
  fileName: string,
): { readonly value: string; readonly nextIndex: number } {
  const hex = text.slice(index + 2, index + 4);
  if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
    throw new Error(`${fileName}: invalid \\x escape at offset ${index}`);
  }
  return {
    value: String.fromCharCode(Number.parseInt(hex, 16)),
    nextIndex: index + 4,
  };
}

function decodeUnicodeEscape(
  text: string,
  index: number,
  fileName: string,
): { readonly value: string; readonly nextIndex: number } {
  const close = text.indexOf("}", index + 3);
  if (close === -1) {
    throw new Error(`${fileName}: unterminated \\u escape at ${index}`);
  }
  const hex = text.slice(index + 3, close).replaceAll("_", "");
  if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) {
    throw new Error(`${fileName}: invalid \\u escape at offset ${index}`);
  }
  return {
    value: String.fromCodePoint(Number.parseInt(hex, 16)),
    nextIndex: close + 1,
  };
}

function decodeEscapeSequence(
  text: string,
  index: number,
  fileName: string,
): { readonly value: string; readonly nextIndex: number } {
  const next = text[index + 1];
  if (next === undefined) {
    throw new Error(`${fileName}: unterminated escape at ${index}`);
  }
  if (next === "\n" || next === "\r") {
    let cursor = index + (next === "\r" && text[index + 2] === "\n" ? 3 : 2);
    while (cursor < text.length && /[ \t\r\n]/.test(text[cursor] ?? "")) {
      cursor += 1;
    }
    return { value: "", nextIndex: cursor };
  }
  const mapped = escapeMap[next];
  if (mapped !== undefined) return { value: mapped, nextIndex: index + 2 };
  if (next === "x") return decodeHexEscape(text, index, fileName);
  if (next === "u" && text[index + 2] === "{") {
    return decodeUnicodeEscape(text, index, fileName);
  }
  throw new Error(`${fileName}: unsupported string escape \\${next}`);
}

function decodeEscapedString(
  text: string,
  start: number,
  fileName: string,
): { readonly value: string; readonly end: number } {
  let index = start + 1;
  let result = "";
  while (index < text.length) {
    const ch = text[index];
    if (ch === '"') return { value: result, end: index + 1 };
    if (ch === "\\") {
      const decoded = decodeEscapeSequence(text, index, fileName);
      result += decoded.value;
      index = decoded.nextIndex;
    } else {
      result += ch;
      index += 1;
    }
  }
  throw new Error(`${fileName}: unterminated string literal at ${start}`);
}

function tryReadCharLiteral(
  text: string,
  start: number,
  fileName: string,
): { readonly value: string; readonly end: number } | undefined {
  let quoteIndex = start;
  if (text[start] === "b" && text[start + 1] === "'") quoteIndex = start + 1;
  else if (text[start] !== "'") return undefined;

  const first = text[quoteIndex + 1];
  if (first === undefined) return undefined;
  if (first === "\\") {
    const decoded = decodeEscapeSequence(text, quoteIndex + 1, fileName);
    if (text[decoded.nextIndex] !== "'") {
      throw new Error(`${fileName}: unterminated char literal at ${start}`);
    }
    return { value: decoded.value, end: decoded.nextIndex + 1 };
  }
  // Distinguish a char literal (`'x'`) from a Rust lifetime (`'static`).
  if (text[quoteIndex + 2] === "'") {
    return { value: first, end: quoteIndex + 3 };
  }
  return undefined;
}

function tryReadRawString(
  text: string,
  start: number,
  fileName: string,
): { readonly value: string; readonly end: number } | undefined {
  let index = start;
  if (text[index] === "b" && text[index + 1] === "r") index += 1;
  if (text[index] !== "r") return undefined;
  index += 1;
  let hashes = 0;
  while (text[index] === "#") {
    hashes += 1;
    index += 1;
  }
  if (text[index] !== '"') return undefined;
  const contentStart = index + 1;
  const closing = `"${"#".repeat(hashes)}`;
  const closeIndex = text.indexOf(closing, contentStart);
  if (closeIndex === -1) {
    throw new Error(`${fileName}: unterminated raw string literal at ${start}`);
  }
  return {
    value: text.slice(contentStart, closeIndex),
    end: closeIndex + closing.length,
  };
}

function skipBlockComment(
  text: string,
  start: number,
  fileName: string,
): number {
  let index = start + 2;
  let depth = 1;
  while (index < text.length && depth > 0) {
    if (text[index] === "/" && text[index + 1] === "*") {
      depth += 1;
      index += 2;
    } else if (text[index] === "*" && text[index + 1] === "/") {
      depth -= 1;
      index += 2;
    } else {
      index += 1;
    }
  }
  if (depth !== 0) {
    throw new Error(`${fileName}: unterminated block comment at ${start}`);
  }
  return index;
}

function readLineComment(
  text: string,
  start: number,
): { readonly token: Token | undefined; readonly end: number } {
  const lineEnd = text.indexOf("\n", start);
  const end = lineEnd === -1 ? text.length : lineEnd;
  const raw = text.slice(start, end).replace(/\r$/, "");
  if (raw.startsWith("///") && !raw.startsWith("////")) {
    const body = raw.slice(3);
    return {
      token: {
        kind: "doc",
        value: body.startsWith(" ") ? body.slice(1) : body,
        start,
        end,
      },
      end,
    };
  }
  if (raw.startsWith("//!")) return { token: undefined, end };
  return {
    token: {
      kind: "comment",
      value: raw.replace(/^\/\/\s?/, ""),
      start,
      end,
    },
    end,
  };
}

function readWordOrNumber(
  text: string,
  start: number,
  pattern: RegExp,
  kind: "ident" | "number",
): Token {
  let end = start + 1;
  while (end < text.length && pattern.test(text[end] ?? "")) end += 1;
  return { kind, value: text.slice(start, end), start, end };
}

function tryReadStringOrCharToken(
  fileName: string,
  text: string,
  index: number,
): { readonly token: Token; readonly end: number } | undefined {
  const ch = text[index] ?? "";
  if (ch === '"' || (ch === "b" && text[index + 1] === '"')) {
    const parsed = decodeEscapedString(
      text,
      ch === "b" ? index + 1 : index,
      fileName,
    );
    return {
      token: {
        kind: "string",
        value: parsed.value,
        start: index,
        end: parsed.end,
      },
      end: parsed.end,
    };
  }
  const charLiteral = tryReadCharLiteral(text, index, fileName);
  if (charLiteral !== undefined) {
    return {
      token: {
        kind: "char",
        value: charLiteral.value,
        start: index,
        end: charLiteral.end,
      },
      end: charLiteral.end,
    };
  }
  const rawString = tryReadRawString(text, index, fileName);
  if (rawString !== undefined) {
    return {
      token: {
        kind: "string",
        value: rawString.value,
        start: index,
        end: rawString.end,
      },
      end: rawString.end,
    };
  }
  return undefined;
}

function readNextToken(
  fileName: string,
  text: string,
  index: number,
): { readonly token: Token | undefined; readonly end: number } {
  const ch = text[index] ?? "";
  if (ch === "/" && text[index + 1] === "/") {
    return readLineComment(text, index);
  }
  if (ch === "/" && text[index + 1] === "*") {
    return { token: undefined, end: skipBlockComment(text, index, fileName) };
  }
  const literal = tryReadStringOrCharToken(fileName, text, index);
  if (literal !== undefined) return literal;
  if (/[A-Za-z_]/.test(ch)) {
    const token = readWordOrNumber(text, index, /[A-Za-z0-9_]/, "ident");
    return { token, end: token.end };
  }
  if (/[0-9]/.test(ch)) {
    const token = readWordOrNumber(text, index, /[0-9_]/, "number");
    return { token, end: token.end };
  }
  if (ch === ":" && text[index + 1] === ":") {
    return {
      token: { kind: "punct", value: "::", start: index, end: index + 2 },
      end: index + 2,
    };
  }
  return {
    token: { kind: "punct", value: ch, start: index, end: index + 1 },
    end: index + 1,
  };
}

export function tokenizeRust(fileName: string, text: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < text.length) {
    if (/\s/.test(text[index] ?? "")) {
      index += 1;
      continue;
    }
    const next = readNextToken(fileName, text, index);
    if (next.token !== undefined) tokens.push(next.token);
    index = next.end;
  }
  return tokens;
}

function appendComment(
  parts: string[],
  text: string,
  previousEnd: number | undefined,
  token: Token,
): void {
  const gap =
    previousEnd === undefined ? "" : text.slice(previousEnd, token.start);
  if (parts.length > 0 && !/\n\s*\n/.test(gap)) {
    parts[parts.length - 1] += `\n${token.value}`;
  } else {
    parts.push(token.value);
  }
}

export class TokenCursor {
  position = 0;

  constructor(
    readonly fileName: string,
    readonly text: string,
    readonly tokens: readonly Token[],
  ) {}

  peek(offset = 0): Token | undefined {
    let cursor = this.position;
    let remaining = offset;
    while (cursor < this.tokens.length) {
      const token = this.tokens[cursor];
      if (
        token !== undefined &&
        token.kind !== "doc" &&
        token.kind !== "comment"
      ) {
        if (remaining === 0) return token;
        remaining -= 1;
      }
      cursor += 1;
    }
    return undefined;
  }

  isNext(kind: TokenKind, value: string): boolean {
    const token = this.peek();
    return token?.kind === kind && token.value === value;
  }

  /** Consumes comments and returns the next code token, or undefined at EOF. */
  nextCode(): Token | undefined {
    while (this.position < this.tokens.length) {
      const token = this.tokens[this.position];
      this.position += 1;
      if (
        token !== undefined &&
        token.kind !== "doc" &&
        token.kind !== "comment"
      ) {
        return token;
      }
    }
    return undefined;
  }

  expect(kind: TokenKind, value?: string): Token {
    const token = this.nextCode();
    if (
      token === undefined ||
      token.kind !== kind ||
      (value !== undefined && token.value !== value)
    ) {
      const expected = value === undefined ? kind : `${kind} '${value}'`;
      const got =
        token === undefined ? "EOF" : `${token.kind} '${token.value}'`;
      throw new Error(`${this.fileName}: expected ${expected}, found ${got}`);
    }
    return token;
  }

  expectSequence(expected: readonly (readonly [TokenKind, string])[]): void {
    for (const [kind, value] of expected) this.expect(kind, value);
  }

  /** Consumes any outer (`#[...]`) or inner (`#![...]`) attributes. */
  skipAttributes(): void {
    while (this.isNext("punct", "#")) {
      this.nextCode();
      if (this.isNext("punct", "!")) this.nextCode();
      this.skipBalanced("[", "]");
    }
  }

  /** Consumes an optional `pub` or `pub(...)` visibility prefix. */
  skipVisibility(): void {
    if (!this.isNext("ident", "pub")) return;
    this.nextCode();
    if (this.isNext("punct", "(")) this.skipBalanced("(", ")");
  }

  skipBalanced(open: string, close: string): void {
    this.expect("punct", open);
    let depth = 1;
    while (depth > 0) {
      const token = this.nextCode();
      if (token === undefined) {
        throw new Error(`${this.fileName}: unclosed '${open}'`);
      }
      if (token.kind === "punct" && token.value === open) depth += 1;
      else if (token.kind === "punct" && token.value === close) depth -= 1;
    }
  }

  /** Reads contiguous `///` doc comments starting at the current position. */
  takeLeadingDocComments(): string {
    const lines: string[] = [];
    while (this.position < this.tokens.length) {
      const token = this.tokens[this.position];
      if (token?.kind === "doc") {
        lines.push(token.value);
        this.position += 1;
      } else if (token?.kind === "comment") {
        this.position += 1;
      } else {
        break;
      }
    }
    return lines.join("\n").trim();
  }

  /** Reads leading `//` comments before an element inside a slice literal. */
  takeLeadingLineComments(): string | null {
    const parts: string[] = [];
    let previousEnd: number | undefined;
    while (this.position < this.tokens.length) {
      const token = this.tokens[this.position];
      if (token?.kind === "comment") {
        appendComment(parts, this.text, previousEnd, token);
        previousEnd = token.end;
        this.position += 1;
      } else if (token?.kind === "doc") {
        throw new Error(
          `${this.fileName}: unexpected /// doc comment inside slice literal`,
        );
      } else {
        break;
      }
    }
    const joined = parts.join("\n\n").trim();
    return joined === "" ? null : joined;
  }
}
