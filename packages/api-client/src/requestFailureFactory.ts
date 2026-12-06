import type { HttpOperation } from "@tearleads/validators/operation";
import type { ApiRequestInstrumentation } from "./apiRequestMetrics";
import {
  type RequestFailureHints,
  requestFailureHints,
} from "./failureResponseHints";
import type { ApiNetworkError } from "./networkFailure";
import type { HttpMethod, RequestFailure, RequestFailureKind } from "./types";

export interface CreateRequestFailureInput {
  readonly code?: string | undefined;
  readonly hints?: RequestFailureHints | undefined;
  readonly instrumentation?: ApiRequestInstrumentation | undefined;
  readonly kind: RequestFailureKind;
  readonly message: string;
  readonly method: HttpMethod;
  readonly networkError?: ApiNetworkError | undefined;
  readonly onError: () => ((message: string) => void) | null;
  readonly operation: Pick<HttpOperation, "method" | "path">;
  readonly path: string;
  readonly status: number | null;
  readonly statusText: string;
}

export function createRequestFailure(
  input: CreateRequestFailureInput,
): RequestFailure {
  const recordReport = input.instrumentation
    ? input.instrumentation.metrics.prepareReportedFailure(
        input.instrumentation.getIdentity(),
        input.operation,
      )
    : undefined;
  return {
    ...(input.code === undefined ? {} : { code: input.code }),
    kind: input.kind,
    message: input.message,
    method: input.method,
    ...(input.networkError ? { networkError: input.networkError } : {}),
    ok: false,
    path: input.path,
    report: () => {
      if (input.kind === "cancelled") return;
      recordReport?.();
      input.onError()?.(input.message);
    },
    status: input.status,
    statusText: input.statusText,
    ...requestFailureHints(input.hints ?? {}),
  };
}
