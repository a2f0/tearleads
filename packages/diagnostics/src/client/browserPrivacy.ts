import type {
  Breadcrumb,
  ClientOptions,
  ErrorEvent,
  Event,
} from "@sentry/core";
import {
  buildSanitizedErrorEvent,
  createFrameSanitizer,
  OMITTED_ERROR_MESSAGE,
  type SentryPrivacyConfig,
  STANDARD_ERROR_TYPES,
} from "../core/privacyCore";
import { createScopedSentryTransport } from "../core/transportCore";
import { isDiagnosticAction, isDiagnosticArea } from "./activity";
import {
  type ApiNetworkTags,
  apiNetworkFailureMessage,
  sanitizeApiNetworkBreadcrumb,
  sanitizeApiNetworkTags,
} from "./apiNetworkFailure";

const BROWSER_SOURCES = new Set([
  "api-network",
  "boundary",
  "log",
  "unhandled-error",
  "unhandled-rejection",
]);
const BROWSER_HANDLED_SOURCES = new Set(["api-network", "boundary", "log"]);
// An explicit boundary, and a network failure (no code failed), still report
// without a usable stack.
const REPORTS_WITHOUT_STACK = new Set(["api-network", "boundary"]);

// The API build a client last heard from: a bare commit count, which names a
// deploy and nothing about the user or their data.
function apiVersionTag(tags: Event["tags"]): { api_version?: string } {
  const { api_version: version } = tags ?? {};
  return typeof version === "string" && /^[1-9]\d{0,15}$/u.test(version)
    ? { api_version: version }
    : {};
}

// Only generated code assets qualify. Never send URLs containing route IDs,
// query strings, fragments, function names, source context, or local variables.
function browserFrameFilename(
  rawFilename: string,
  config: SentryPrivacyConfig,
): string | null {
  let url: URL;
  try {
    url = new URL(rawFilename);
  } catch {
    return null;
  }
  const filename =
    url.protocol === "app:"
      ? url.pathname
      : url.origin === config.origin
        ? url.pathname
        : "";
  if (!filename) return null;
  return filename === config.scriptPath || config.scriptPaths?.has(filename)
    ? filename
    : null;
}

// Undefined for other sources; null when a network event's tags fail review.
function networkTags(
  source: string,
  tags: Event["tags"],
  routes: ReadonlySet<string> | undefined,
): Partial<ApiNetworkTags> | null | undefined {
  return source === "api-network"
    ? sanitizeApiNetworkTags(tags, routes)
    : undefined;
}

export function sanitizeBreadcrumb(
  breadcrumb: Breadcrumb,
  routes?: ReadonlySet<string>,
): Breadcrumb | null {
  if (breadcrumb.category === "api.network")
    return sanitizeApiNetworkBreadcrumb(breadcrumb, routes);
  const { area, action } = breadcrumb.data ?? {};
  if (
    breadcrumb.category !== "app.activity" ||
    !isDiagnosticArea(area) ||
    !isDiagnosticAction(action)
  )
    return null;
  return {
    category: "app.activity",
    level: "info",
    data: { area, action },
    ...(typeof breadcrumb.timestamp === "number" &&
    Number.isFinite(breadcrumb.timestamp)
      ? { timestamp: breadcrumb.timestamp }
      : {}),
  };
}

function browserDiagnosticPolicy(
  tags: Event["tags"],
  network: Partial<ApiNetworkTags> | undefined,
) {
  if (network) {
    return {
      level: "warning" as const,
      message: apiNetworkFailureMessage(network.api_network_class ?? ""),
      policyTags: {
        ...apiVersionTag(tags),
        ...network,
        privacy: "network-allowlist-v1",
      },
    };
  }
  return {
    level: "error" as const,
    message: OMITTED_ERROR_MESSAGE,
    policyTags: { ...apiVersionTag(tags), privacy: "allowlist-v2" },
  };
}

function browserExceptionType(
  type: string | undefined,
  network: Partial<ApiNetworkTags> | undefined,
): string {
  if (network) return "ApiNetworkError";
  const candidate = type ?? "Error";
  return STANDARD_ERROR_TYPES.has(candidate) ? candidate : "Error";
}

// Reconstruct from an allowlist rather than redacting: client error messages
// can contain decrypted user content.
export function sanitizeBrowserSentryEvent(
  event: Event,
  config: SentryPrivacyConfig,
): ErrorEvent | null {
  if (config.runtime !== undefined || event.type !== undefined) return null;
  const { area, diagnostic_source: source } = event.tags ?? {};
  if (typeof source !== "string" || !BROWSER_SOURCES.has(source)) return null;
  // A network failure carries reviewed tags and no stack: no code failed.
  const network = networkTags(source, event.tags, config.routeTemplates);
  if (network === null) return null;
  const sanitizeFrames = createFrameSanitizer(
    (filename) => browserFrameFilename(filename, config),
    network !== undefined,
  );
  // Clients report only the first exception. Anonymous Chrome DevTools and
  // extension-only failures have no admitted stack and are dropped; an
  // explicit boundary or network report still sends without one.
  const exceptions = (
    event.exception?.values?.length ? event.exception.values : [{}]
  ).slice(0, 1);
  if (
    sanitizeFrames(exceptions[0]?.stacktrace?.frames ?? []).length === 0 &&
    !REPORTS_WITHOUT_STACK.has(source)
  )
    return null;
  const policy = browserDiagnosticPolicy(event.tags, network);
  const breadcrumbs = (event.breadcrumbs ?? [])
    .map((breadcrumb) => sanitizeBreadcrumb(breadcrumb, config.routeTemplates))
    .filter((breadcrumb): breadcrumb is Breadcrumb => breadcrumb !== null)
    .slice(-30);
  return buildSanitizedErrorEvent({
    area: isDiagnosticArea(area) ? area : "app",
    breadcrumbs,
    config,
    event,
    exceptions,
    handled: BROWSER_HANDLED_SOURCES.has(source),
    level: policy.level,
    message: policy.message,
    policyTags: policy.policyTags,
    resolveExceptionType: (type) => browserExceptionType(type, network),
    sanitizeFrames,
    source,
  });
}

export function createBrowserSentryTransport(
  config: SentryPrivacyConfig,
): ClientOptions["transport"] {
  return createScopedSentryTransport({
    budgetResetMs: config.budgetResetMs,
    sanitize: (event) => sanitizeBrowserSentryEvent(event, config),
  });
}
