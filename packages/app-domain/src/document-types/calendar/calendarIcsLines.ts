export interface IcsContentLine {
  readonly name: string;
  readonly params: ReadonlyMap<string, string>;
  readonly value: string;
}

export function unfoldIcsLines(rawText: string): string[] {
  const withoutBom = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  const normalized = withoutBom.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
  const unfolded: string[] = [];
  for (const line of normalized.split("\n")) {
    if (
      (line.startsWith(" ") || line.startsWith("\t")) &&
      unfolded.length > 0
    ) {
      unfolded[unfolded.length - 1] += line.slice(1);
    } else if (line.length > 0) {
      unfolded.push(line);
    }
  }
  return unfolded;
}

function findUnquotedColon(line: string): number {
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === '"') inQuotes = !inQuotes;
    else if (line[i] === ":" && !inQuotes) return i;
  }
  return -1;
}

function splitUnquotedSemicolons(header: string): string[] {
  const segments: string[] = [];
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i < header.length; i += 1) {
    if (header[i] === '"') inQuotes = !inQuotes;
    else if (header[i] === ";" && !inQuotes) {
      segments.push(header.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(header.slice(start));
  return segments;
}

function stripOptionalQuotes(value: string): string {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"')
    ? value.slice(1, -1)
    : value;
}

export function parseContentLine(line: string): IcsContentLine | null {
  const colonIndex = findUnquotedColon(line);
  if (colonIndex <= 0) return null;

  const segments = splitUnquotedSemicolons(line.slice(0, colonIndex));
  const name = (segments[0] ?? "").trim().toUpperCase();
  if (name.length === 0) return null;

  const params = new Map<string, string>();
  for (let i = 1; i < segments.length; i += 1) {
    const segment = segments[i] ?? "";
    const eqIndex = segment.indexOf("=");
    if (eqIndex <= 0) continue;
    const paramName = segment.slice(0, eqIndex).trim().toUpperCase();
    const paramValue = stripOptionalQuotes(segment.slice(eqIndex + 1).trim());
    if (paramName.length > 0) params.set(paramName, paramValue);
  }
  return { name, params, value: line.slice(colonIndex + 1) };
}

export function unescapeIcsText(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "\\" && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === "n" || next === "N") {
        out += "\n";
        i += 1;
        continue;
      }
      if (next === "\\" || next === "," || next === ";") {
        out += next;
        i += 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}
