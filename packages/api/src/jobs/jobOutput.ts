import { AsyncLocalStorage } from "node:async_hooks";
import type {
  JobRunOutputLevel,
  JobRunOutputLine,
  JobRunOutputRecord,
} from "@tearleads/api-shared/schema";

/**
 * Bounds on what one run keeps. A line past `maxLineChars` is cut; lines past
 * `maxLines`, or past `maxBytes` in all, are counted and dropped.
 */
export const JOB_OUTPUT_LIMITS = {
  maxBytes: 64 * 1024,
  maxLineChars: 4_000,
  maxLines: 200,
} as const;

const LEVELS: readonly JobRunOutputLevel[] = [
  "debug",
  "error",
  "info",
  "log",
  "warn",
];
const REDACTED = "[redacted]";
/** Shorter values are too likely to occur by chance to be worth redacting. */
const MIN_REDACTED_LENGTH = 8;
const TEE = Symbol.for("tearleads.jobOutputTee");

interface CaptureScope {
  readonly output: JobOutput;
  readonly step: string | null;
}

const scopes = new AsyncLocalStorage<CaptureScope>();
/** Console calls are synchronous, so this counts tees on the current stack. */
let teeDepth = 0;

/**
 * Wraps each console method so a call made inside `capture` is also kept for
 * the run. The Worker serves requests in the same isolate while a run is in
 * flight; only calls whose async context descends from a capture are kept, so
 * their lines never reach a run. Re-checked on every capture, so a method a
 * test or library replaced afterwards is wrapped again.
 */
function ensureConsoleTee(): void {
  for (const level of LEVELS) {
    const current: unknown = Reflect.get(console, level);
    if (typeof current !== "function" || Reflect.get(current, TEE) === true) {
      continue;
    }
    const tee = (...args: unknown[]): void => {
      // A wrapper installed above an older tee is wrapped by a newer one, so
      // one call can pass through two tees; only the outermost keeps it.
      if (teeDepth === 0) {
        const scope = scopes.getStore();
        try {
          scope?.output.append(level, scope.step, args);
        } catch {
          // Keeping a line must never break the console call itself.
        }
      }
      teeDepth += 1;
      try {
        Reflect.apply(current, console, args);
      } finally {
        teeDepth -= 1;
      }
    };
    Reflect.set(tee, TEE, true);
    Reflect.set(console, level, tee);
  }
}

/** A malformed escape must not throw: this runs before any job does. */
function decodedPassword(password: string): string {
  try {
    return decodeURIComponent(password);
  } catch {
    return password;
  }
}

/**
 * The forms of one secret to look for. A URL is also matched without its
 * trailing slashes, the form a request to one of its paths prints, and a URL
 * carrying credentials has its password redacted on its own as well, since a
 * driver may print it apart from the URL. Each form is also matched as JSON
 * escapes it, since a logged object is written as JSON.
 */
function secretForms(value: string | undefined): string[] {
  const trimmed = value?.trim().replace(/\/+$/u, "");
  if (!trimmed) return [];
  const forms = [trimmed];
  if (URL.canParse(trimmed)) {
    const { password } = new URL(trimmed);
    if (password) forms.push(password, decodedPassword(password));
  }
  return [
    ...new Set(
      forms.flatMap((form) => [form, JSON.stringify(form).slice(1, -1)]),
    ),
  ].filter((form) => form.length >= MIN_REDACTED_LENGTH);
}

function cut(text: string): string {
  return text.length > JOB_OUTPUT_LIMITS.maxLineChars
    ? `${text.slice(0, JOB_OUTPUT_LIMITS.maxLineChars)}… [cut]`
    : text;
}

function formatError(error: Error, depth: number): string {
  const head = error.stack?.includes(error.message)
    ? error.stack
    : `${error.name}: ${error.message}`;
  if (depth > 2 || !(error instanceof AggregateError)) return head;
  const nested = error.errors.map(
    (inner: unknown) =>
      `  ${formatValue(inner, depth + 1).replaceAll("\n", "\n  ")}`,
  );
  return [head, ...nested].join("\n");
}

function formatValue(value: unknown, depth = 0): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return formatError(value, depth);
  if (value === undefined || typeof value === "function") return String(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** The console output of one run, collected across its steps. */
export class JobOutput {
  readonly #lines: JobRunOutputLine[] = [];
  readonly #redactions: readonly string[];
  readonly #now: () => Date;
  #bytes = 0;
  #omittedLines = 0;
  #sealed = false;

  constructor(
    options: {
      /** Secret values to replace wherever a line contains them. */
      readonly redact?: readonly (string | undefined)[];
      readonly now?: () => Date;
    } = {},
  ) {
    // Longest first, so a secret containing another is replaced whole.
    this.#redactions = [
      ...new Set((options.redact ?? []).flatMap(secretForms)),
    ].sort((left, right) => right.length - left.length);
    this.#now = options.now ?? (() => new Date());
  }

  /** `text` with every secret this output keeps out replaced. */
  redact(text: string): string {
    let redacted = text;
    for (const secret of this.#redactions) {
      redacted = redacted.replaceAll(secret, REDACTED);
    }
    return redacted;
  }

  /** Runs `work`, keeping what it writes to the console under `step`. */
  capture<T>(step: string | null, work: () => Promise<T>): Promise<T> {
    ensureConsoleTee();
    return scopes.run({ output: this, step }, work);
  }

  append(
    level: JobRunOutputLevel,
    step: string | null,
    args: readonly unknown[],
  ): void {
    // Work a step left running (a timer, a detached promise) can still log
    // after the run is stored; those lines have nowhere to go.
    if (this.#sealed) return;
    const text = cut(
      this.redact(args.map((arg) => formatValue(arg)).join(" ")),
    );
    const bytes = new TextEncoder().encode(text).byteLength;
    // Once one line is dropped, every later one is too, so what is kept is
    // always a prefix and `omittedLines` always counts the end.
    if (
      this.#omittedLines > 0 ||
      this.#lines.length >= JOB_OUTPUT_LIMITS.maxLines ||
      this.#bytes + bytes > JOB_OUTPUT_LIMITS.maxBytes
    ) {
      this.#omittedLines += 1;
      return;
    }
    this.#bytes += bytes;
    this.#lines.push({ at: this.#now().toISOString(), level, step, text });
  }

  /** Stops collecting and returns what was kept. */
  seal(): JobRunOutputRecord {
    this.#sealed = true;
    return { lines: [...this.#lines], omittedLines: this.#omittedLines };
  }
}
