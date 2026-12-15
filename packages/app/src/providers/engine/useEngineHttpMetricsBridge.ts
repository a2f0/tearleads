import type { EngineClient } from "@tearleads/client-sdk";
import { resolveCanonicalApiOrigin } from "@tearleads/client-sdk/engine-workflows";
import {
  documentSyncOperation,
  type HttpOperation,
  protocolOperations,
  updateOrganizationProfileOperation,
  updateOrganizationRosterEntryOperation,
} from "@tearleads/validators/operation";
import { useEffect, useRef } from "react";
import { getApiRequestMetrics } from "../api/apiRequestMetrics";

interface CompiledOperationRoute {
  readonly method: string;
  readonly operation: HttpOperation;
  readonly segments: ReadonlyArray<string>;
}

const COMPILED_ROUTES: ReadonlyArray<CompiledOperationRoute> =
  protocolOperations
    .map((operation) => ({
      method: operation.method.toUpperCase(),
      operation,
      segments: splitPathSegments(operation.path),
    }))
    // Prefer literal segments over `{param}` placeholders when paths overlap.
    .sort((left, right) => {
      const leftLiterals = left.segments.filter(
        (segment) => !isParamSegment(segment),
      ).length;
      const rightLiterals = right.segments.filter(
        (segment) => !isParamSegment(segment),
      ).length;
      return rightLiterals - leftLiterals;
    });

function splitPathSegments(pathname: string): string[] {
  return pathname.split("/").filter((segment) => segment.length > 0);
}

function isParamSegment(segment: string): boolean {
  return segment.startsWith("{") && segment.endsWith("}");
}

function decodePathParam(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function matchRouteSegments(
  expectedSegments: ReadonlyArray<string>,
  actualSegments: ReadonlyArray<string>,
): Readonly<Record<string, string>> | null {
  const params: Record<string, string> = {};
  for (let index = 0; index < expectedSegments.length; index += 1) {
    const expected = expectedSegments[index];
    const actual = actualSegments[index];
    if (expected === undefined || actual === undefined) {
      return null;
    }
    if (isParamSegment(expected)) {
      params[expected.slice(1, -1)] = decodePathParam(actual);
    } else if (expected !== actual) {
      return null;
    }
  }
  return params;
}

function matchProtocolOperation(
  method: string,
  pathname: string,
): {
  readonly operation: HttpOperation;
  readonly params: Readonly<Record<string, string>>;
} | null {
  const upperMethod = method.toUpperCase();
  const actualSegments = splitPathSegments(pathname);
  for (const route of COMPILED_ROUTES) {
    if (
      route.method !== upperMethod ||
      route.segments.length !== actualSegments.length
    ) {
      continue;
    }
    const params = matchRouteSegments(route.segments, actualSegments);
    if (params) {
      return { operation: route.operation, params };
    }
  }
  return null;
}

function readServerTimingDuration(
  parameters: readonly string[],
): number | null {
  for (const parameter of parameters) {
    const separator = parameter.indexOf("=");
    if (separator < 0) continue;
    if (parameter.slice(0, separator).trim().toLowerCase() !== "dur") continue;
    const value = parameter
      .slice(separator + 1)
      .trim()
      .replace(/^"(.*)"$/, "$1");
    if (!/^\d+(\.\d+)?$/.test(value)) return null;
    return Number(value);
  }
  return null;
}

function parseServerTimingHeader(header: string | undefined): {
  readonly databaseMs: number | null;
  readonly totalMs: number | null;
} | null {
  if (!header) return null;
  let totalMs: number | null = null;
  let databaseMs: number | null = null;
  const seen = new Set<string>();
  for (const entry of header.split(",")) {
    const [name = "", ...parameters] = entry.split(";");
    const metric = name.trim().toLowerCase();
    if (metric !== "total" && metric !== "db") continue;
    if (seen.has(metric)) continue;
    seen.add(metric);
    const duration = readServerTimingDuration(parameters);
    if (metric === "total") totalMs = duration;
    else databaseMs = duration;
  }
  return totalMs === null && databaseMs === null
    ? null
    : { databaseMs, totalMs };
}

function resolveTrackedResourceId(
  operation: HttpOperation,
  params: Readonly<Record<string, string>>,
): string | null {
  const { documentId, organizationId, userId } = params;
  if (operation.id === documentSyncOperation.id) {
    return documentId ?? null;
  }
  if (operation.id === updateOrganizationProfileOperation.id) {
    return organizationId ?? null;
  }
  if (operation.id === updateOrganizationRosterEntryOperation.id) {
    return userId ?? null;
  }
  return null;
}

type EngineHttpMetricEvent = Parameters<
  Parameters<NonNullable<EngineClient["onHttpMetric"]>>[0]
>[0];

type EngineHttpMetricStartEvent = Extract<
  EngineHttpMetricEvent,
  { readonly phase: "start" }
>;

type EngineHttpMetricFinishEvent = Exclude<
  EngineHttpMetricEvent,
  EngineHttpMetricStartEvent
>;

function parseSameOriginUrl(url: string, apiOrigin: string): URL | null {
  try {
    const parsed = new URL(url, apiOrigin);
    return parsed.origin === apiOrigin ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeMetricMethod(method: string): HttpOperation["method"] {
  switch (method.toUpperCase()) {
    case "DELETE":
      return "DELETE";
    case "PATCH":
      return "PATCH";
    case "POST":
      return "POST";
    case "PUT":
      return "PUT";
    default:
      return "GET";
  }
}

function normalizeMetricPath(pathname: string): HttpOperation["path"] {
  return pathname.startsWith("/") ? `/${pathname.slice(1)}` : `/${pathname}`;
}

function buildMetricOperation(
  method: string,
  pathname: string,
): {
  readonly matched: ReturnType<typeof matchProtocolOperation>;
  readonly operation: Pick<HttpOperation, "id" | "method" | "path">;
} {
  const matched = matchProtocolOperation(method, pathname);
  const normalizedMethod = normalizeMetricMethod(method);
  const normalizedPath = normalizeMetricPath(pathname);
  const operation: Pick<HttpOperation, "id" | "method" | "path"> =
    matched?.operation ?? {
      id: `${normalizedMethod} ${normalizedPath}`,
      method: normalizedMethod,
      path: normalizedPath,
    };
  return { matched, operation };
}

function handleHttpMetricStart(input: {
  readonly apiOrigin: string;
  readonly event: EngineHttpMetricStartEvent;
  readonly identity: string | null;
  readonly inFlight: Map<number, ActiveHttpMetricMeasurement>;
  readonly metrics: ReturnType<typeof getApiRequestMetrics>;
}): void {
  const { apiOrigin, event, identity, inFlight, metrics } = input;
  const parsed = parseSameOriginUrl(event.url, apiOrigin);
  if (!parsed) {
    return;
  }
  const { matched, operation } = buildMetricOperation(
    event.method,
    parsed.pathname,
  );
  const finish = metrics.begin(identity, operation);
  const resourceId = matched
    ? resolveTrackedResourceId(matched.operation, matched.params)
    : null;
  const releaseResource = resourceId
    ? metrics.beginResource(identity, operation, resourceId)
    : null;
  const previous = inFlight.get(event.requestId);
  if (previous) {
    previous.releaseResource?.();
    previous.finish("cancelled");
  }
  inFlight.set(event.requestId, { finish, releaseResource });
}

function handleHttpMetricFinish(
  event: EngineHttpMetricFinishEvent,
  inFlight: Map<number, ActiveHttpMetricMeasurement>,
): void {
  const active = inFlight.get(event.requestId);
  if (!active) {
    return;
  }
  inFlight.delete(event.requestId);
  active.releaseResource?.();
  active.finish(event.outcome, parseServerTimingHeader(event.serverTiming));
}

interface ActiveHttpMetricMeasurement {
  readonly finish: (
    outcome: "succeeded" | "failed" | "cancelled",
    serverTiming?: {
      readonly databaseMs: number | null;
      readonly totalMs: number | null;
    } | null,
  ) => void;
  readonly releaseResource: (() => void) | null;
}

/**
 * Mirrors HTTP requests executed by the Rust sync/workflow runner into the
 * host's {@link ApiRequestMetrics} ledger so System Monitor request counts,
 * endpoint timings, and per-resource in-flight spinners reflect Rust engine
 * network activity identically to legacy `ApiClient` traffic.
 */
export function useEngineHttpMetricsBridge(input: {
  readonly apiBaseUrl: string;
  readonly engineClient: EngineClient | null;
  readonly localIdentityNamespace: string | undefined;
  readonly signingFingerprint: string | null;
}): void {
  const {
    apiBaseUrl,
    engineClient,
    localIdentityNamespace,
    signingFingerprint,
  } = input;
  const signingFingerprintRef = useRef(signingFingerprint);
  signingFingerprintRef.current = signingFingerprint;

  useEffect(() => {
    if (!engineClient?.onHttpMetric) {
      return undefined;
    }
    const apiOrigin = resolveCanonicalApiOrigin(apiBaseUrl);
    if (!apiOrigin) {
      return undefined;
    }
    const metrics = getApiRequestMetrics(apiBaseUrl, localIdentityNamespace);
    const inFlight = new Map<number, ActiveHttpMetricMeasurement>();

    const unsubscribe = engineClient.onHttpMetric((event) => {
      if (event.phase === "start") {
        handleHttpMetricStart({
          apiOrigin,
          event,
          identity: signingFingerprintRef.current,
          inFlight,
          metrics,
        });
        return;
      }
      handleHttpMetricFinish(event, inFlight);
    });

    return () => {
      unsubscribe();
      for (const active of inFlight.values()) {
        active.releaseResource?.();
        active.finish("cancelled");
      }
      inFlight.clear();
    };
  }, [apiBaseUrl, engineClient, localIdentityNamespace]);
}
