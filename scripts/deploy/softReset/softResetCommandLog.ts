import { closeSync, openSync, readSync, statSync } from "node:fs";
import { basename } from "node:path";

export type CommandOutputVisibility = "private" | "local-build-tail";

const MAX_TAIL_LINES = 40;
const MAX_TAIL_BYTES = 4096;
const MAX_COMMAND_DISPLAY_CHARS = 160;

function statSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function skipCsiSequence(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const current = text.charCodeAt(i);
    i += 1;
    if (current >= 0x40 && current <= 0x7e) break;
  }
  return i;
}

function skipOscSequence(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const current = text.charCodeAt(i);
    if (current === 0x07) return i + 1;
    if (current === 0x1b && text.charCodeAt(i + 1) === 0x5c) return i + 2;
    i += 1;
  }
  return i;
}

function skipAnsiSequence(text: string, index: number): number {
  const next = text.charCodeAt(index + 1);
  if (next === 0x5b) return skipCsiSequence(text, index + 2);
  if (next === 0x5d) return skipOscSequence(text, index + 2);
  return index + 1;
}

function isPrintableOrWhitespace(code: number): boolean {
  return code === 0x09 || code === 0x0a || (code >= 0x20 && code !== 0x7f);
}

function sanitizeTerminalText(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 0x1b) {
      i = skipAnsiSequence(text, i);
      continue;
    }
    if (code === 0x0d) {
      if (text.charCodeAt(i + 1) !== 0x0a) out += "\n";
      i += 1;
      continue;
    }
    if (isPrintableOrWhitespace(code)) out += text[i];
    i += 1;
  }
  return out;
}

function needsQuoting(value: string): boolean {
  if (value.length === 0) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function formatCommandSummary(args: readonly string[]): string {
  if (args.length === 0) return "";
  const isPsql = basename(args[0] ?? "") === "psql";
  const parts: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (isPsql && i > 0 && args[i - 1] === "-c") {
      parts.push("<sql>");
      continue;
    }
    parts.push(needsQuoting(arg) ? JSON.stringify(arg) : arg);
  }
  const joined = parts.join(" ");
  if (joined.length <= MAX_COMMAND_DISPLAY_CHARS) return joined;
  return `${joined.slice(0, MAX_COMMAND_DISPLAY_CHARS - 3)}...`;
}

export interface BoundedTail {
  readonly text: string;
  readonly sizeBytes: number;
  readonly shownLines: number;
  readonly truncated: boolean;
}

export function readBoundedTail(
  path: string,
  maxLines = MAX_TAIL_LINES,
  maxBytes = MAX_TAIL_BYTES,
): BoundedTail {
  const sizeBytes = statSize(path);
  if (sizeBytes === 0) {
    return { text: "", sizeBytes: 0, shownLines: 0, truncated: false };
  }
  const readLength = Math.min(sizeBytes, maxBytes);
  const startOffset = sizeBytes - readLength;
  const buffer = Buffer.allocUnsafe(readLength);
  let totalRead = 0;
  const fd = openSync(path, "r");
  try {
    while (totalRead < readLength) {
      const read = readSync(
        fd,
        buffer,
        totalRead,
        readLength - totalRead,
        startOffset + totalRead,
      );
      if (read <= 0) break;
      totalRead += read;
    }
  } finally {
    closeSync(fd);
  }
  const decoded = sanitizeTerminalText(
    buffer.subarray(0, totalRead).toString("utf8"),
  );
  const trimmed = decoded.endsWith("\n") ? decoded.slice(0, -1) : decoded;
  let lines = trimmed.split("\n");
  let truncated = startOffset > 0;
  if (startOffset > 0) {
    if (lines.length > 1) {
      lines = lines.slice(1);
    } else if (lines[0]) {
      lines = [lines[0].replace(/^\uFFFD+/, "")];
    }
  }
  if (lines.length > maxLines) {
    lines = lines.slice(-maxLines);
    truncated = true;
  }
  return {
    text: lines.join("\n"),
    sizeBytes,
    shownLines: lines.length,
    truncated,
  };
}

function formatTailSections(errPath: string, outPath: string): string[] {
  const sections: string[] = [];
  for (const [label, path] of [
    ["stderr", errPath],
    ["stdout", outPath],
  ] as const) {
    const tail = readBoundedTail(path);
    if (tail.sizeBytes === 0 || !tail.text.trim()) continue;
    const unit = tail.shownLines === 1 ? "line" : "lines";
    const scope = tail.truncated
      ? `last ${tail.shownLines} ${unit}, truncated from ${tail.sizeBytes} B`
      : `${tail.shownLines} ${unit}`;
    sections.push(`--- ${label} tail (${scope}) ---`, tail.text);
  }
  return sections;
}

export function formatCommandFailure(options: {
  readonly args: readonly string[];
  readonly code: number | null;
  readonly sequence: number;
  readonly prefix: string;
  readonly visibility: CommandOutputVisibility;
}): string {
  const { args, code, sequence, prefix, visibility } = options;
  const tool = basename(args[0] ?? "");
  const exitDetail =
    code === null ? "terminated without exit code" : `exit code ${code}`;
  const summary = formatCommandSummary(args);
  const errPath = `${prefix}.err`;
  const outPath = `${prefix}.out`;
  const lines = [
    `${tool} failed; ${exitDetail}${summary ? ` (${summary})` : ""}.`,
    `Private command-${sequence} logs:`,
    `  stderr (${statSize(errPath)} B): ${errPath}`,
    `  stdout (${statSize(outPath)} B): ${outPath}`,
  ];
  if (visibility === "local-build-tail") {
    lines.push(...formatTailSections(errPath, outPath));
  }
  return lines.join("\n");
}
