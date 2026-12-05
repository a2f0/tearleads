import type { ClientOptions, ErrorEvent, Event } from "@sentry/core";
import {
  buildSanitizedErrorEvent,
  createFrameSanitizer,
  OMITTED_ERROR_MESSAGE,
  type SentryPrivacyConfig,
  STANDARD_ERROR_TYPES,
} from "../core/privacyCore";
import { createScopedSentryTransport } from "../core/transportCore";
import {
  API_VOLATILE_POOL_TAGS,
  apiErrorMessage,
  sanitizeApiTags,
} from "./api/apiDiagnostics";
import { sanitizeApiRequestTags } from "./api/apiRequestContext";
import { API_ERROR_TYPES } from "./api/apiVocabulary";
import { createDiscardReports } from "./api/discardReports";

// Each server runtime admits only failures its host raises: the API installs no
// process-wide handlers; the Electrobun main process does.
const SERVER_SOURCES = {
  api: new Set(["background-error", "request-error", "websocket-error"]),
  "electrobun-main": new Set([
    "background-error",
    "request-error",
    "unhandled-error",
    "unhandled-rejection",
  ]),
};
const SERVER_HANDLED_SOURCES = new Set([
  "background-error",
  "request-error",
  "websocket-error",
]);

function safeServerErrorType(
  type: string,
  runtime: "api" | "electrobun-main",
): string {
  if (STANDARD_ERROR_TYPES.has(type)) return type;
  return runtime === "api" && API_ERROR_TYPES.has(type) ? type : "Error";
}

// The API's compiled executable also reports app:/// and repository-relative
// frames. The Electrobun launcher always runs an absolute bundle path, so any
// other spelling there is foreign code (for example an eval carrying a borrowed
// sourceURL).
function serverFrameFilename(
  filename: string,
  runtime: "api" | "electrobun-main",
  serverRoot: string,
): string {
  const windowsRoot = /^(?:[A-Za-z]:[\\/]|\\\\)/u.test(serverRoot);
  const root = windowsRoot ? serverRoot.replaceAll("\\", "/") : serverRoot;
  const path = windowsRoot ? filename.replaceAll("\\", "/") : filename;
  if (path.startsWith(`${root}/`)) return path.slice(root.length);
  if (runtime !== "api") return "";
  return filename.startsWith("app:///")
    ? filename.slice("app://".length)
    : `/${filename}`;
}

function resolveServerFilename(
  rawFilename: string,
  runtime: "api" | "electrobun-main",
  config: SentryPrivacyConfig,
): string | null {
  const serverRoot = config.serverSourceRoot;
  if (!serverRoot) return null;
  const filename = serverFrameFilename(rawFilename, runtime, serverRoot);
  return filename && config.scriptPaths?.has(filename) ? filename : null;
}

function serverDiagnosticPolicy(
  tags: Event["tags"],
  runtime: "api" | "electrobun-main",
  routes: ReadonlySet<string> | undefined,
) {
  if (runtime === "api") {
    const apiTags = sanitizeApiTags(tags);
    return {
      tags: {
        ...apiTags,
        ...sanitizeApiRequestTags(tags, routes),
        privacy: "api-allowlist-v3",
      },
      message: apiErrorMessage(apiTags),
    };
  }
  return {
    tags: { privacy: "allowlist-v2" },
    message: OMITTED_ERROR_MESSAGE,
  };
}

// Reconstruct from an allowlist rather than redacting: API drivers can include
// credentials, SQL values, and request data in exception messages.
export function sanitizeServerSentryEvent(
  event: Event,
  config: SentryPrivacyConfig,
): ErrorEvent | null {
  const runtime = config.runtime;
  if (!runtime || event.type !== undefined) return null;
  const { diagnostic_source: source } = event.tags ?? {};
  if (typeof source !== "string" || !SERVER_SOURCES[runtime].has(source))
    return null;
  const sanitizeFrames = createFrameSanitizer((filename) =>
    resolveServerFilename(filename, runtime, config),
  );
  // The API keeps its last five chained exceptions; Electrobun main reports
  // only the first.
  const allExceptions = event.exception?.values?.length
    ? event.exception.values
    : [{}];
  const exceptions =
    runtime === "api" ? allExceptions.slice(-5) : allExceptions.slice(0, 1);
  const policy = serverDiagnosticPolicy(
    event.tags,
    runtime,
    config.routeTemplates,
  );
  return buildSanitizedErrorEvent({
    area: runtime,
    breadcrumbs: [],
    config,
    event,
    exceptions,
    handled: SERVER_HANDLED_SOURCES.has(source),
    level: "error",
    message: policy.message,
    policyTags: policy.tags,
    resolveExceptionType: (type) =>
      safeServerErrorType(type ?? "Error", runtime),
    sanitizeFrames,
    source,
  });
}

export function createServerSentryTransport(
  config: SentryPrivacyConfig,
): ClientOptions["transport"] {
  return createScopedSentryTransport({
    budgetResetMs: config.budgetResetMs,
    createDiscards: config.runtime === "api" ? createDiscardReports : undefined,
    sanitize: (event) => sanitizeServerSentryEvent(event, config),
    volatileTags: config.runtime === "api" ? API_VOLATILE_POOL_TAGS : undefined,
  });
}
