import { closeSync, openSync, readSync, statSync } from "node:fs";
import { basename } from "node:path";

export type CommandOutputVisibility = "private" | "local-build-tail";

const MAX_TAIL_LINES = 40;
const MAX_TAIL_BYTES = 4096;
const MAX_COMMAND_DISPLAY_CHARS = 160;

const LOCAL_BUILD_ENV_ALLOWLIST =
  /^(?:HOME|PATH|TMPDIR|TEMP|TMP|USER|LOGNAME|SHELL|TERM|LANG|TZ|CI|NO_COLOR|FORCE_COLOR|CC|CXX|AR|RANLIB|SDKROOT|DEVELOPER_DIR|MACOSX_DEPLOYMENT_TARGET|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS|HTTP_PROXY|HTTPS_PROXY|NO_PROXY|ALL_PROXY|http_proxy|https_proxy|no_proxy|all_proxy|LC_[A-Z0-9_]+|XDG_[A-Z0-9_]+|CARGO_[A-Z0-9_]+|RUST[A-Z0-9_]*|BUN_[A-Z0-9_]+|TURBO_[A-Z0-9_]+|MISE_[A-Z0-9_]+|BINARYEN_[A-Z0-9_]+|CMAKE_[A-Z0-9_]+|PKG_CONFIG_[A-Z0-9_]+|HOMEBREW_[A-Z0-9_]+|TEARLEADS_(?:CORE|WASM|PAGE_WASM|ENGINE_WASM|DEV_ENGINE_WASM)_[A-Z0-9_]+)$/;

const SECRET_ENV_NAME =
  /(?:TOKEN|SECRET|PASSWORD|PASSWD|KEY|AUTH|CREDENTIAL|COOKIE|SESSION|WEBHOOK|DSN)/i;

const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi;

export function buildLocalTailEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) =>
        LOCAL_BUILD_ENV_ALLOWLIST.test(key) && !SECRET_ENV_NAME.test(key),
    ),
  );
}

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
    if (current === 0x0a) return i;
    if (current === 0x07 || current === 0x9c) return i + 1;
    if (current === 0x1b && text.charCodeAt(i + 1) === 0x5c) return i + 2;
    i += 1;
  }
  return i;
}

function skipEscSequence(text: string, start: number): number {
  let i = start;
  while (i < text.length) {
    const current = text.charCodeAt(i);
    if (current >= 0x20 && current <= 0x2f) {
      i += 1;
      continue;
    }
    if (current >= 0x30 && current <= 0x7e) return i + 1;
    return i;
  }
  return i;
}

function skipControlSequence(
  text: string,
  index: number,
  code: number,
): number {
  if (code === 0x9b) return skipCsiSequence(text, index + 1);
  if (code === 0x9d) return skipOscSequence(text, index + 1);
  if (code !== 0x1b) return -1;
  const next = text.charCodeAt(index + 1);
  if (next === 0x5b) return skipCsiSequence(text, index + 2);
  if (next === 0x5d) return skipOscSequence(text, index + 2);
  return skipEscSequence(text, index + 1);
}

function isPrintableOrWhitespace(code: number): boolean {
  return (
    code === 0x09 ||
    code === 0x0a ||
    (code >= 0x20 && code < 0x7f) ||
    code >= 0xa0
  );
}

function sanitizeTerminalText(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    const afterEscape = skipControlSequence(text, i, code);
    if (afterEscape !== -1) {
      i = afterEscape;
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

function redactSensitiveArg(
  args: readonly string[],
  index: number,
  tool: string,
): string | null {
  const arg = args[index] ?? "";
  const previous = index > 0 ? args[index - 1] : undefined;
  if (tool === "psql" && previous === "-c") return "<sql>";
  if (tool === "aws" && previous === "--endpoint-url") return "<endpoint>";
  if (tool === "aws" && arg.startsWith("--endpoint-url="))
    return "--endpoint-url=<endpoint>";
  return null;
}

export function formatCommandSummary(args: readonly string[]): string {
  if (args.length === 0) return "";
  const tool = basename(args[0] ?? "");
  const parts: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const redacted = redactSensitiveArg(args, i, tool);
    if (redacted !== null) {
      parts.push(redacted);
      continue;
    }
    const arg = args[i] ?? "";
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
  ).replace(URL_USERINFO_RE, "$1<redacted>@");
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
