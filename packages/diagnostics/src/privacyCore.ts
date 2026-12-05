import type { Breadcrumb, ErrorEvent, Event, StackFrame } from "@sentry/core";

export interface SentryPrivacyConfig {
  origin: string;
  scriptPath: string;
  environment: "staging" | "production";
  release: string;
  // Web and mobile report the tier's app dist and the API the bare tier. Each
  // Electrobun build target has its own app dist, because one commit's builds
  // serve different bundles at the same app:/// URLs.
  dist:
    | "staging-app"
    | "production-app"
    | "staging"
    | "production"
    | `${"staging" | "production"}-app-${"linux-arm64" | "linux-x64" | "macos-arm64" | "win-x64"}`;
  scriptPaths?: ReadonlySet<string>;
  serverSourceRoot?: string;
  runtime?: "api" | "electrobun-main";
  budgetResetMs?: number;
  routeTemplates?: ReadonlySet<string>;
}

export const STANDARD_ERROR_TYPES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "URIError",
  "EvalError",
  "AggregateError",
]);

export const OMITTED_ERROR_MESSAGE = "Application error (message omitted)";

function safeFramePosition(
  frame: StackFrame,
  filename: string,
): StackFrame | null {
  if (
    typeof frame.lineno !== "number" ||
    !Number.isSafeInteger(frame.lineno) ||
    frame.lineno < 1
  )
    return null;
  return {
    filename: `app://${filename}`,
    lineno: frame.lineno,
    ...(Number.isSafeInteger(frame.colno) && (frame.colno ?? -1) >= 0
      ? { colno: frame.colno }
      : {}),
    in_app: true,
  };
}

export function createFrameSanitizer(
  resolveFilename: (filename: string) => string | null,
  frameless = false,
): (frames: StackFrame[]) => StackFrame[] {
  return (frames: StackFrame[]): StackFrame[] =>
    frameless
      ? []
      : frames
          .map((frame) => {
            if (typeof frame.filename !== "string") return null;
            const filename = resolveFilename(frame.filename);
            return filename ? safeFramePosition(frame, filename) : null;
          })
          .filter((frame): frame is StackFrame => frame !== null)
          .slice(-40);
}

function eventIdentity(event: Event): {
  readonly event_id?: string;
  readonly timestamp: number;
} {
  return {
    ...(typeof event.event_id === "string" &&
    /^[a-f0-9]{32}$/u.test(event.event_id)
      ? { event_id: event.event_id }
      : {}),
    timestamp:
      typeof event.timestamp === "number" && Number.isFinite(event.timestamp)
        ? event.timestamp
        : Date.now() / 1000,
  };
}

interface SanitizedEventInput {
  readonly area: string;
  readonly breadcrumbs: Breadcrumb[];
  readonly config: SentryPrivacyConfig;
  readonly event: Event;
  readonly exceptions: ReadonlyArray<{
    readonly stacktrace?: { readonly frames?: StackFrame[] };
    readonly type?: string;
  }>;
  readonly handled: boolean;
  readonly level: "error" | "warning";
  readonly message: string;
  readonly policyTags: Readonly<Record<string, string | undefined>>;
  readonly resolveExceptionType: (type: string | undefined) => string;
  readonly sanitizeFrames: (frames: StackFrame[]) => StackFrame[];
  readonly source: string;
}

export function buildSanitizedErrorEvent(
  input: SanitizedEventInput,
): ErrorEvent {
  return {
    type: undefined,
    ...eventIdentity(input.event),
    platform: "javascript",
    level: input.level,
    environment: input.config.environment,
    release: input.config.release,
    dist: input.config.dist,
    // Prevent Sentry's event ingestion from inferring the sender's IP as a user.
    user: { ip_address: "0.0.0.0" },
    tags: {
      area: input.area,
      diagnostic_source: input.source,
      ...input.policyTags,
    },
    exception: {
      values: input.exceptions.map((exception) => {
        const frames = input.sanitizeFrames(exception.stacktrace?.frames ?? []);
        return {
          type: input.resolveExceptionType(exception.type),
          value: input.message,
          ...(frames.length ? { stacktrace: { frames } } : {}),
          mechanism: { type: "generic", handled: input.handled },
        };
      }),
    },
    breadcrumbs: input.breadcrumbs,
  };
}
