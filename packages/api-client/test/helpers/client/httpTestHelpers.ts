import { expect } from "bun:test";
import { SESSION_ERROR_CODES } from "@tearleads/validators/response";
import { HttpResponse, http } from "msw";
import { ApiClient } from "../../../src/ApiClient";
import type { RequestFailure, RequestResult } from "../../../src/types";
import {
  apiBaseUrl,
  type CapturedHttpCall,
  captureHttpCall,
  server,
} from "../apiClientTestHarness";

export function expiredSessionResponse(
  error = "Session expired",
  statusText?: string,
): Response {
  return HttpResponse.json(
    {
      code: SESSION_ERROR_CODES.refreshRequired,
      error,
    },
    {
      status: 401,
      ...(statusText === undefined ? {} : { statusText }),
    },
  );
}

export function droppedJsonStream(prefix: string): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(prefix));
      controller.error(new TypeError("The network connection was lost."));
    },
  });
}

export function droppedJsonStreamResponse(prefix: string): Response {
  return new HttpResponse(droppedJsonStream(prefix), {
    headers: { "Content-Type": "application/json" },
  });
}

export function createErrorTrackingClient(baseUrl = apiBaseUrl) {
  const client = new ApiClient(baseUrl);
  const errors: string[] = [];
  const networkErrors = { count: 0 };
  client.setOnError((message) => {
    errors.push(message);
  });
  client.setOnNetworkError(() => {
    networkErrors.count += 1;
  });
  return { client, errors, networkErrors };
}

export function createRenewingSessionClient(options?: {
  readonly initialToken?: string;
  readonly renewedToken?: string;
  readonly onRenew?: () => void;
}) {
  const { client, errors, networkErrors } = createErrorTrackingClient();
  client.setAuthToken(options?.initialToken ?? "expired-session");
  const renewals = { count: 0 };
  client.setOnSessionExpired(() => {
    renewals.count += 1;
    client.setAuthToken(options?.renewedToken ?? "renewed-session");
    options?.onRenew?.();
    return true;
  });
  return { client, errors, networkErrors, renewals };
}

export function createRetiringRenewalClient() {
  const scope = { current: true };
  const { client, renewals } = createRenewingSessionClient({
    initialToken: "original",
    onRenew: () => {
      scope.current = false;
    },
    renewedToken: "renewed",
  });
  return { client, renewals, scope };
}

export function createRecordingApiClient(
  reply: (request: Request) => Response | Promise<Response>,
) {
  const calls: CapturedHttpCall[] = [];
  server.use(
    http.all(`${apiBaseUrl}/*`, async ({ request }) => {
      calls.push(await captureHttpCall(request));
      return reply(request);
    }),
  );
  return { calls, client: new ApiClient(apiBaseUrl) };
}

export function createAuthenticatedClient(token: string) {
  const client = new ApiClient(apiBaseUrl);
  client.setAuthToken(token);
  return client;
}

export function expectAuthorizedGetCalls(
  calls: readonly CapturedHttpCall[],
  path: string,
  tokens: readonly string[],
) {
  expect(
    calls.map((call) => ({
      authorization: call.authorization,
      input: call.url,
      method: call.method,
    })),
  ).toEqual(
    tokens.map((token) => ({
      authorization: `Bearer ${token}`,
      input: `${apiBaseUrl}${path}`,
      method: "GET",
    })),
  );
}

export function expectSingleAnonymousGet(
  calls: readonly CapturedHttpCall[],
  path: string,
) {
  expect(calls).toEqual([
    {
      authorization: null,
      body: null,
      contentType: null,
      method: "GET",
      url: `${apiBaseUrl}${path}`,
    },
  ]);
}

export async function runPostConflictResult<T>(
  path: string,
  body: Record<string, unknown>,
  send: (client: ApiClient) => Promise<RequestResult<T>>,
): Promise<RequestFailure> {
  server.use(
    http.post(`${apiBaseUrl}${path}`, () =>
      HttpResponse.json(body, { status: 409, statusText: "Conflict" }),
    ),
  );
  const result = await send(new ApiClient(apiBaseUrl));
  expect(result).toMatchObject({ ok: false, status: 409 });
  if (result.ok) {
    throw new Error(`Expected 409 conflict failure for ${path}`);
  }
  return result;
}

export async function withBufferedFetch<T>(
  createResponse: () => Response,
  run: () => Promise<T>,
  onFinally?: () => void,
): Promise<T> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = Object.assign(async () => createResponse(), originalFetch);
  try {
    return await run();
  } finally {
    onFinally?.();
    globalThis.fetch = originalFetch;
  }
}
