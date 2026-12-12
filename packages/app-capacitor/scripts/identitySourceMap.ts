const BASE64 =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/** One Base64 VLQ field of a source map's mappings. */
function vlq(value: number): string {
  let rest = value < 0 ? (-value << 1) | 1 : value << 1;
  let encoded = "";
  do {
    const digit = rest & 31;
    rest >>>= 5;
    encoded += BASE64.charAt(rest > 0 ? digit | 32 : digit);
  } while (rest > 0);
  return encoded;
}

/**
 * A source map whose only source is `code` itself, mapping every column to
 * the same line and column, so a stack frame resolves to where it was raised.
 */
export function identitySourceMap(code: string, file: string, source: string) {
  let sourceLine = 0;
  let sourceColumn = 0;
  const mappings = code
    .split("\n")
    .map((line, lineIndex) => {
      const segments: string[] = [];
      for (let column = 0; column < line.length; column += 1) {
        // Generated columns restart each line; the other fields carry over.
        segments.push(
          vlq(column === 0 ? 0 : 1) +
            vlq(0) +
            vlq(lineIndex - sourceLine) +
            vlq(column - sourceColumn),
        );
        sourceLine = lineIndex;
        sourceColumn = column;
      }
      return segments.join(",");
    })
    .join(";");
  return {
    version: 3,
    file,
    sources: [source],
    sourcesContent: [code],
    names: [],
    mappings,
  };
}
