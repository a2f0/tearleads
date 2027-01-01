import { expect } from "bun:test";
import {
  commitOrganizationGroupPolicyOperation,
  getPrincipalPolicyOperation,
} from "@tearleads/validators/operation";
import { HttpResponse, http, passthrough } from "msw";
import type { ApiRequestRuntime } from "../../../src/apiRequestRuntime";
import { okResponseGuard } from "../../../src/operationResponse";
import { principalHistoryRequest } from "../../../src/principalHistoryRequest";
import type { RequestResultOptions } from "../../../src/types";
import { createPrincipalPolicyRequest } from "../apiClientTestFactories";
import { server as mockServer } from "../apiClientTestHarness";

export function allowLoopback(): void {
  mockServer.use(http.all(/^http:\/\/127\.0\.0\.1:\d+\//, () => passthrough()));
}

export function preparationPendingBody(step?: number) {
  return {
    code: "principal_history_preparation_pending",
    committed: false,
    progressToken:
      step === undefined ? "a".repeat(64) : step.toString(16).padStart(64, "0"),
  };
}

export const preparationFailureKinds = [
  "network",
  "malformed",
  "busy",
  "uncertain503",
  "abort",
  "identity",
] as const;

export type PreparationFailureKind = (typeof preparationFailureKinds)[number];

export function preparationFailureResponse(
  failure: PreparationFailureKind,
  controller: AbortController,
  onIdentityChange: () => void,
): Response {
  if (failure === "network") return HttpResponse.error();
  if (failure === "busy" || failure === "uncertain503") {
    return HttpResponse.json(
      {
        code: "principal_history_preparation_unavailable",
        error: "Busy",
        ...(failure === "busy" ? { committed: false } : {}),
      },
      { status: 503 },
    );
  }
  if (failure === "abort") controller.abort();
  if (failure === "identity") onIdentityChange();
  return HttpResponse.json(
    { ...preparationPendingBody(), committed: failure === "malformed" },
    { status: 202 },
  );
}

export function createSlowJsonBodyResponse(
  delayMs: number,
  onTimer: (timer: ReturnType<typeof setTimeout>) => void,
): Response {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{"));
        timer = setTimeout(() => controller.close(), delayMs);
        onTimer(timer);
      },
      cancel() {
        clearTimeout(timer);
      },
    }),
    { headers: { "Content-Type": "application/json" } },
  );
}

export function commitGroupPolicyPayload() {
  return {
    groupPolicy: createPrincipalPolicyRequest(),
    organizationPolicy: createPrincipalPolicyRequest(),
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function runPrincipalHistoryObjectRequest(
  runtime: ApiRequestRuntime,
  method: "GET" | "PUT",
  input?: {
    readonly options?: RequestResultOptions;
    readonly requestTimeoutMs?: number;
  },
) {
  return principalHistoryRequest(runtime, {
    method,
    operation:
      method === "GET"
        ? getPrincipalPolicyOperation
        : commitOrganizationGroupPolicyOperation,
    options: input?.options ?? { reportErrors: false },
    path: "/principal",
    ...(input?.requestTimeoutMs === undefined
      ? {}
      : { requestTimeoutMs: input.requestTimeoutMs }),
    validator: isObjectRecord,
  });
}

export function runPrincipalPolicyDeadlineRequest(
  runtime: ApiRequestRuntime,
  requestTimeoutMs: number,
  options: RequestResultOptions = { reportErrors: false },
) {
  return principalHistoryRequest(runtime, {
    method: "GET",
    operation: getPrincipalPolicyOperation,
    options,
    path: "/principal",
    requestTimeoutMs,
    validator: okResponseGuard(getPrincipalPolicyOperation),
  });
}

export function expectCancelledContextChanged(result: unknown): void {
  expect(result).toMatchObject({
    code: "principal_history_context_changed",
    kind: "cancelled",
    ok: false,
  });
}
