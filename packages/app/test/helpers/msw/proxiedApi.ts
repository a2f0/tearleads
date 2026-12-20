import { HttpResponse } from "msw";
import {
  type ProxiedApiRequest,
  recordProxiedApiResponse,
} from "../proxiedApiResponse";
import { ensureTestApiApp } from "./testApiApp";

const proxiedApiRequests: ProxiedApiRequest[] = [];
const proxiedStorageRequests: ProxiedApiRequest[] = [];

interface ProxiedApiNetworkActivitySnapshot {
  activeRequestCount: number;
  completedRequestCount: number;
}

export interface TestApiAppHandlerOptions {
  /** Holds a request (e.g. registration) until the returned promise settles. */
  holdRequest?: (request: Request) => Promise<void> | undefined;
  responseDelayMs?: number;
  /** Serves another answer than the API's, as a dishonest server would. */
  rewriteResponse?: (request: Request, response: Response) => Promise<Response>;
}

interface ActiveProxiedApiRequest {
  readonly label: string;
  readonly startedAt: number;
}

// In-flight proxied requests, so a settle timeout can name what it waited on.
const activeProxiedApiRequests = new Set<ActiveProxiedApiRequest>();

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function remainingTimeoutMs(deadline: number): number {
  return Math.max(0, deadline - Date.now());
}

async function waitForProxiedApiRequestsToDrain(
  deadline: number,
): Promise<void> {
  while (activeProxiedApiRequests.size > 0) {
    const remainingMs = remainingTimeoutMs(deadline);
    if (remainingMs <= 0) {
      return;
    }

    await delay(Math.min(10, remainingMs));
  }
}

function completedRequestCount(): number {
  return proxiedApiRequests.length + proxiedStorageRequests.length;
}

async function waitForProxiedApiNetworkIdle(
  timeoutMs = 500,
  quietMs = 50,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  let lastRequestCount = completedRequestCount();
  let quietStartedAt = Date.now();

  while (Date.now() <= deadline) {
    await waitForProxiedApiRequestsToDrain(deadline);

    const nextRequestCount = completedRequestCount();
    if (
      activeProxiedApiRequests.size === 0 &&
      nextRequestCount === lastRequestCount
    ) {
      if (Date.now() - quietStartedAt >= quietMs) {
        return true;
      }
    } else {
      lastRequestCount = nextRequestCount;
      quietStartedAt = Date.now();
    }

    const remainingMs = remainingTimeoutMs(deadline);
    if (remainingMs <= 0) {
      break;
    }

    await delay(Math.min(10, remainingMs));
  }

  return false;
}

export function getProxiedApiNetworkActivitySnapshot(): ProxiedApiNetworkActivitySnapshot {
  return {
    activeRequestCount: activeProxiedApiRequests.size,
    completedRequestCount: completedRequestCount(),
  };
}

export const PROXIED_API_SETTLE_TIMEOUT_MS = 10_000;

export async function waitForProxiedApiRequestsToSettle(
  timeoutMs = PROXIED_API_SETTLE_TIMEOUT_MS,
  quietMs = 50,
): Promise<void> {
  const settled = await waitForProxiedApiNetworkIdle(timeoutMs, quietMs);
  if (settled) {
    return;
  }

  const state = getProxiedApiNetworkActivitySnapshot();
  const now = Date.now();
  const active = [...activeProxiedApiRequests]
    .map(({ label, startedAt }) => `${label} (${now - startedAt}ms)`)
    .join(", ");
  throw new Error(
    `Timed out waiting for proxied API network idle before resetting mock server. activeRequests=${state.activeRequestCount} [${active}], completedRequests=${state.completedRequestCount}, timeoutMs=${timeoutMs}, quietMs=${quietMs}`,
  );
}

export function listProxiedApiRequests(): ReadonlyArray<ProxiedApiRequest> {
  return [...proxiedApiRequests];
}

export function listProxiedStorageRequests(): ReadonlyArray<ProxiedApiRequest> {
  return [...proxiedStorageRequests];
}

function toHeadersObject(headers: Headers): Record<string, string> {
  return Object.fromEntries(headers as unknown as Iterable<[string, string]>);
}

async function cloneRequestForForwarding(request: Request): Promise<{
  readonly forwarded: Request;
  readonly requestBody: ArrayBuffer | null;
}> {
  const requestBody =
    request.method === "GET" ||
    request.method === "HEAD" ||
    request.method === "OPTIONS"
      ? null
      : await request.arrayBuffer();
  const forwarded =
    requestBody === null
      ? new Request(request.url, {
          method: request.method,
          headers: request.headers,
        })
      : new Request(request.url, {
          method: request.method,
          headers: request.headers,
          body: requestBody,
        });
  return { forwarded, requestBody };
}

export async function proxyRequestToApiApp(
  request: Request,
  options: TestApiAppHandlerOptions = {},
): Promise<Response> {
  const activeRequest: ActiveProxiedApiRequest = {
    label: `${request.method} ${new URL(request.url).pathname}`,
    startedAt: Date.now(),
  };
  activeProxiedApiRequests.add(activeRequest);
  try {
    await options.holdRequest?.(request);
    const apiApp = await ensureTestApiApp();
    const { forwarded, requestBody } = await cloneRequestForForwarding(request);
    const answer = await apiApp.fetch(forwarded);
    const response =
      (await options.rewriteResponse?.(request, answer)) ?? answer;
    if (options.responseDelayMs !== undefined && options.responseDelayMs > 0) {
      await delay(options.responseDelayMs);
    }

    const { record, responseBytes } = await recordProxiedApiResponse({
      request,
      requestBody,
      response,
    });
    proxiedApiRequests.push(record);

    return new HttpResponse(responseBytes, {
      status: response.status,
      headers: toHeadersObject(response.headers),
    });
  } finally {
    activeProxiedApiRequests.delete(activeRequest);
  }
}

export async function proxyRequestToBlobStorage(
  request: Request,
): Promise<Response> {
  const activeRequest: ActiveProxiedApiRequest = {
    label: `STORAGE ${request.method} ${new URL(request.url).pathname}`,
    startedAt: Date.now(),
  };
  activeProxiedApiRequests.add(activeRequest);
  try {
    const apiApp = await ensureTestApiApp();
    const { forwarded, requestBody } = await cloneRequestForForwarding(request);
    const response = await apiApp.fetchBlobStorage(forwarded);
    const { record, responseBytes } = await recordProxiedApiResponse({
      request,
      requestBody,
      response,
    });
    proxiedStorageRequests.push(record);
    return new HttpResponse(
      responseBytes.byteLength > 0 ? responseBytes : null,
      {
        status: response.status,
        headers: toHeadersObject(response.headers),
      },
    );
  } finally {
    activeProxiedApiRequests.delete(activeRequest);
  }
}

export function clearProxiedApiRequests(): void {
  activeProxiedApiRequests.clear();
  proxiedApiRequests.length = 0;
  proxiedStorageRequests.length = 0;
}
