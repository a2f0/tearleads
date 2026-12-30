import {
  readRustAttributeBody,
  rustAttributeOpen,
  skipRustComment,
  skipRustLiteral,
  skipRustTriviaOrLiteral,
} from "./rustSourceScan";

const rustNonWireValueScopePattern =
  /^packages\/core\/crates\/tearleads-engine\/src\/(?:sync|admin)\/.+\.rs$/;

const rustWireBoundaryFilePattern =
  /(?:^|\/)(?:(?:wire|http|json_body|ws_codec)\.rs|[^/]+_(?:wire|parse|http|http_blocking)\.rs|(?:wire|http|ws_codec)_[^/]+\.rs)$/;

const rustJsonValueType =
  "(?:(?:::\\s*)?serde_json\\s*::\\s*(?:value\\s*::\\s*)?)?Value";

const rustRefValueParamPattern = new RegExp(
  `&(?:\\s*'[A-Za-z_][A-Za-z0-9_]*\\b)?(?:\\s*mut\\b)?\\s*(?:${rustJsonValueType}\\b|\\[\\s*${rustJsonValueType}\\s*\\])`,
  "g",
);

const rustItemKeywords = new Set(
  "const enum extern fn impl macro_rules mod static struct trait type union use".split(
    " ",
  ),
);

const rustItemQualifiers = new Set(["async", "const", "default", "unsafe"]);

/**
 * Whether a non-test Rust source path falls under the non-wire `&Value`
 * parameter ratchet (`tearleads-engine/src/{sync,admin}`, excluding explicit
 * wire, HTTP, JSON-parse, and WebSocket-codec boundary modules).
 */
export function isRustNonWireValueCheckedFile(filePath: string): boolean {
  return (
    rustNonWireValueScopePattern.test(filePath) &&
    !rustWireBoundaryFilePattern.test(filePath)
  );
}

function isIdentContinue(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

function skipWhitespaceAndComments(source: string, start: number): number {
  let i = start;
  while (i < source.length) {
    const commentEnd = skipRustComment(source, i);
    if (commentEnd >= 0) i = commentEnd;
    else if (/\s/.test(source[i] ?? "")) i += 1;
    else break;
  }
  return i;
}

function readIdent(
  source: string,
  start: number,
): { readonly name: string; readonly end: number } | null {
  let i = start;
  const raw = source[i] === "r" && source[i + 1] === "#";
  if (raw) i += 2;
  if (!source[i] || !/[A-Za-z_]/.test(source[i] ?? "")) return null;
  const identStart = i;
  i += 1;
  while (isIdentContinue(source[i])) i += 1;
  const ident = source.slice(identStart, i);
  return { name: raw ? `r#${ident}` : ident, end: i };
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; ) {
    const litEnd = skipRustLiteral(text, i);
    if (litEnd >= 0) {
      i = litEnd;
      continue;
    }
    const ch = text[i];
    if (ch === "(" || ch === "[" || ch === "{") depth += 1;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
    } else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
    i += 1;
  }
  parts.push(text.slice(start));
  return parts;
}

function skipToClosingDelimiter(
  source: string,
  start: number,
  openCh: string,
  closeCh: string,
): number {
  let depth = 1;
  let i = start;
  while (i < source.length && depth > 0) {
    const skipped = skipRustTriviaOrLiteral(source, i);
    if (skipped >= 0) {
      i = skipped;
      continue;
    }
    if (source[i] === openCh) depth += 1;
    else if (source[i] === closeCh) depth -= 1;
    i += 1;
  }
  return i;
}

function unwrapCall(text: string, callee: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith(callee) || !trimmed.endsWith(")")) return null;
  const open = skipWhitespaceAndComments(trimmed, callee.length);
  if (trimmed[open] !== "(") return null;
  const closeEnd = skipToClosingDelimiter(trimmed, open + 1, "(", ")");
  return closeEnd === trimmed.length
    ? trimmed.slice(open + 1, trimmed.length - 1)
    : null;
}

function isCfgTestPredicate(predicate: string): boolean {
  const trimmed = predicate.trim();
  if (trimmed === "test") return true;
  const allInner = unwrapCall(trimmed, "all");
  return (
    allInner !== null && splitTopLevelCommas(allInner).some(isCfgTestPredicate)
  );
}

function isCfgTestAttribute(body: string): boolean {
  const inner = unwrapCall(body, "cfg");
  return inner !== null && isCfgTestPredicate(inner);
}

function startsRustItem(source: string, start: number): boolean {
  let i = start;
  while (i < source.length) {
    i = skipWhitespaceAndComments(source, i);
    const ident = readIdent(source, i);
    if (!ident) return false;
    if (ident.name === "pub") {
      i = skipWhitespaceAndComments(source, ident.end);
      if (source[i] === "(") {
        i = skipToClosingDelimiter(source, i + 1, "(", ")");
      }
      continue;
    }
    if (ident.name === "extern" || ident.name === "const") return true;
    if (rustItemQualifiers.has(ident.name)) {
      i = ident.end;
      continue;
    }
    return rustItemKeywords.has(ident.name);
  }
  return false;
}

function skipLeadingAttributes(source: string, start: number): number {
  let i = skipWhitespaceAndComments(source, start);
  while (i < source.length && source[i] === "#") {
    const open = rustAttributeOpen(source, i);
    const attr = open >= 0 ? readRustAttributeBody(source, open) : null;
    if (!attr) break;
    i = skipWhitespaceAndComments(source, attr.end);
  }
  return i;
}

const closingForOpen: Readonly<Record<string, string>> = {
  "(": ")",
  "[": "]",
  "{": "}",
};

function skipBalancedGroup(source: string, i: number): number {
  const ch = source[i] ?? "";
  const closer = closingForOpen[ch];
  return closer ? skipToClosingDelimiter(source, i + 1, ch, closer) : -1;
}

function skipRustCfgTestItem(source: string, start: number): number {
  let i = skipLeadingAttributes(source, start);
  const isItem = startsRustItem(source, i);
  while (i < source.length) {
    const skipped = skipRustTriviaOrLiteral(source, i);
    if (skipped >= 0) {
      i = skipped;
      continue;
    }
    const ch = source[i];
    if (ch === "(" || ch === "[") {
      i = skipBalancedGroup(source, i);
      continue;
    }
    if (ch === "{") return skipToClosingDelimiter(source, i + 1, "{", "}");
    if (ch === ";" || (!isItem && ch === ",")) return i + 1;
    if (ch === "}" || ch === ")" || ch === "]") return i;
    i += 1;
  }
  return i;
}

function isRustArrowAt(source: string, i: number): boolean {
  const ch = source[i];
  return (ch === "-" || ch === "=") && source[i + 1] === ">";
}

function skipNestedInType(source: string, i: number): number {
  const skipped = skipRustTriviaOrLiteral(source, i);
  if (skipped >= 0) return skipped;
  const grouped = skipBalancedGroup(source, i);
  if (grouped >= 0) return grouped;
  return isRustArrowAt(source, i) ? i + 2 : -1;
}

function skipRustGenerics(source: string, start: number): number {
  let angles = 1;
  let i = start;
  while (i < source.length) {
    const nested = skipNestedInType(source, i);
    if (nested >= 0) {
      i = nested;
      continue;
    }
    if (source[i] === "<") angles += 1;
    else if (source[i] === ">") {
      angles -= 1;
      if (angles === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

function skipCfgTestParam(source: string, start: number): number {
  let angles = 0;
  let i = start;
  while (i < source.length) {
    const nested = skipNestedInType(source, i);
    if (nested >= 0) {
      i = nested;
      continue;
    }
    const ch = source[i];
    if (ch === ")") return i;
    if (ch === "<") angles += 1;
    else if (ch === ">") angles = Math.max(0, angles - 1);
    else if (ch === "," && angles === 0) return i + 1;
    i += 1;
  }
  return i;
}

function skipParamAttribute(source: string, hashIndex: number): number {
  const open = rustAttributeOpen(source, hashIndex);
  const attr = open >= 0 ? readRustAttributeBody(source, open) : null;
  if (!attr) return -1;
  return isCfgTestAttribute(attr.body)
    ? skipCfgTestParam(source, attr.end)
    : attr.end;
}

function skipParamTriviaOrAttr(
  source: string,
  i: number,
  depth: number,
): number {
  const skipped = skipRustTriviaOrLiteral(source, i);
  if (skipped >= 0) return skipped;
  return depth === 1 && source[i] === "#" ? skipParamAttribute(source, i) : -1;
}

function readRustFnParamList(
  source: string,
  openParen: number,
): { readonly text: string; readonly end: number } | null {
  const parts: string[] = [];
  let depth = 1;
  for (let i = openParen + 1; i < source.length; ) {
    const skipped = skipParamTriviaOrAttr(source, i, depth);
    if (skipped >= 0) {
      parts.push(" ");
      i = skipped;
      continue;
    }
    const ch = source[i] ?? "";
    if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return { text: parts.join(""), end: i + 1 };
    }
    parts.push(ch);
    i += 1;
  }
  return null;
}

function isFnKeywordAt(source: string, i: number): boolean {
  return (
    source[i] === "f" &&
    source[i + 1] === "n" &&
    !isIdentContinue(source[i - 1]) &&
    source[i - 1] !== "#" &&
    !isIdentContinue(source[i + 2])
  );
}

function readFnParamsAfterKeyword(
  source: string,
  afterFn: number,
): { readonly text: string; readonly end: number } | null {
  let j = skipWhitespaceAndComments(source, afterFn);
  const ident = readIdent(source, j);
  if (!ident) return null;
  j = skipWhitespaceAndComments(source, ident.end);
  if (source[j] === "<") {
    const genEnd = skipRustGenerics(source, j + 1);
    if (genEnd < 0) return null;
    j = skipWhitespaceAndComments(source, genEnd);
  }
  return source[j] === "(" ? readRustFnParamList(source, j) : null;
}

function countRefValueParams(paramsText: string): number {
  let count = 0;
  rustRefValueParamPattern.lastIndex = 0;
  while (rustRefValueParamPattern.exec(paramsText)) count += 1;
  return count;
}

function advancePastAttribute(
  source: string,
  hashIndex: number,
  braceDepth: number,
): {
  readonly next: number;
  readonly braceDepth: number;
  readonly stop: boolean;
} | null {
  const open = rustAttributeOpen(source, hashIndex);
  if (open < 0) return null;
  const attr = readRustAttributeBody(source, open);
  if (!attr) return { next: open + 1, braceDepth, stop: false };
  if (!isCfgTestAttribute(attr.body)) {
    return { next: attr.end, braceDepth, stop: false };
  }
  if (source[hashIndex + 1] !== "!") {
    return {
      next: skipRustCfgTestItem(source, attr.end),
      braceDepth,
      stop: false,
    };
  }
  if (braceDepth === 0) return { next: source.length, braceDepth, stop: true };
  return {
    next: skipToClosingDelimiter(source, attr.end, "{", "}"),
    braceDepth: Math.max(0, braceDepth - 1),
    stop: false,
  };
}

function scanFnKeywordStep(
  source: string,
  i: number,
): { readonly added: number; readonly next: number } {
  const params = readFnParamsAfterKeyword(source, i + 2);
  return params
    ? { added: countRefValueParams(params.text), next: params.end }
    : { added: 0, next: i + 2 };
}

interface ScanState {
  count: number;
  braceDepth: number;
  i: number;
  stop: boolean;
}

function stepNonWireScan(source: string, state: ScanState): void {
  const skipped = skipRustTriviaOrLiteral(source, state.i);
  if (skipped >= 0) {
    state.i = skipped;
    return;
  }
  const attrStep =
    source[state.i] === "#"
      ? advancePastAttribute(source, state.i, state.braceDepth)
      : null;
  if (attrStep) {
    state.stop = attrStep.stop;
    state.i = attrStep.next;
    state.braceDepth = attrStep.braceDepth;
    return;
  }
  const ch = source[state.i];
  if (ch === "{") {
    state.braceDepth += 1;
    state.i += 1;
  } else if (ch === "}") {
    state.braceDepth = Math.max(0, state.braceDepth - 1);
    state.i += 1;
  } else if (isFnKeywordAt(source, state.i)) {
    const step = scanFnKeywordStep(source, state.i);
    state.count += step.added;
    state.i = step.next;
  } else {
    state.i += 1;
  }
}

/**
 * Counts `&Value` and `&[Value]` (including lifetimes, `mut`, and
 * `serde_json::Value` paths) inside non-test Rust `fn` parameter lists,
 * ignoring comments, string/char literals, return types, and `#[cfg(test)]`
 * items or parameters.
 */
export function countRustNonWireValueParams(source: string): number {
  const state: ScanState = { count: 0, braceDepth: 0, i: 0, stop: false };
  while (state.i < source.length && !state.stop) {
    stepNonWireScan(source, state);
  }
  return state.count;
}

function readExternalModDeclStem(source: string, start: number): string | null {
  let i = skipLeadingAttributes(source, start);
  const first = readIdent(source, i);
  if (!first) return null;
  if (first.name === "pub") {
    i = skipWhitespaceAndComments(source, first.end);
    if (source[i] === "(") {
      i = skipToClosingDelimiter(source, i + 1, "(", ")");
    }
    i = skipWhitespaceAndComments(source, i);
  }
  const modKw = first.name === "pub" ? readIdent(source, i) : first;
  if (modKw?.name !== "mod") return null;
  const modName = readIdent(
    source,
    skipWhitespaceAndComments(source, modKw.end),
  );
  if (!modName) return null;
  const after = skipWhitespaceAndComments(source, modName.end);
  if (source[after] !== ";") return null;
  return modName.name.startsWith("r#") ? modName.name.slice(2) : modName.name;
}

function readCfgTestModAt(
  modSource: string,
  hashIndex: number,
): { readonly stem: string | null; readonly end: number } | null {
  if (modSource[hashIndex] !== "#" || modSource[hashIndex + 1] !== "[") {
    return null;
  }
  const attr = readRustAttributeBody(modSource, hashIndex + 1);
  if (!attr) return null;
  const stem = isCfgTestAttribute(attr.body)
    ? readExternalModDeclStem(modSource, attr.end)
    : null;
  return { stem, end: attr.end };
}

/**
 * Returns module stems declared with an external `#[cfg(test)] [pub(...)] mod <name>;`
 * statement at top level in a parent `mod.rs` file.
 */
export function cfgTestModuleStems(modSource: string): ReadonlySet<string> {
  const stems = new Set<string>();
  for (let i = 0; i < modSource.length; ) {
    const skipped = skipRustTriviaOrLiteral(modSource, i);
    if (skipped >= 0) {
      i = skipped;
    } else if (modSource[i] === "{") {
      i = skipToClosingDelimiter(modSource, i + 1, "{", "}");
    } else {
      const modAttr = readCfgTestModAt(modSource, i);
      if (modAttr) {
        if (modAttr.stem) stems.add(modAttr.stem);
        i = modAttr.end;
      } else {
        i += 1;
      }
    }
  }
  return stems;
}
