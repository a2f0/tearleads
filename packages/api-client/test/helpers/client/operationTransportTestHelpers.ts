import { createJsonOperationTransport } from "../../../src/operationTransport";
import { createOperationTransport } from "../../../src/operationTransportFactory";
import type {
  OperationResponseRequestFn,
  RequestFailure,
  RequestResult,
  ResponseRequestValidationFailureInput,
} from "../../../src/types";

export function makeRequestFailure(
  input: ResponseRequestValidationFailureInput,
): RequestFailure {
  return {
    kind: input.kind,
    message: input.message,
    method: input.method,
    ok: false,
    path: input.path,
    report: () => {},
    status: input.status,
    statusText: input.statusText,
  };
}

export function createStubResponseRequest(
  responder: (...args: unknown[]) => Promise<RequestResult<Response>>,
  onReportFailure?: (input: ResponseRequestValidationFailureInput) => void,
): OperationResponseRequestFn {
  return Object.assign(responder, {
    reportFailure(input: ResponseRequestValidationFailureInput) {
      onReportFailure?.(input);
      return makeRequestFailure(input);
    },
  }) as OperationResponseRequestFn;
}

export function createJsonTransportWithResponse(
  response: Response | (() => Response),
  onReportFailure?: (input: ResponseRequestValidationFailureInput) => void,
) {
  const request = createStubResponseRequest(
    async () => ({
      data: typeof response === "function" ? response() : response,
      ok: true as const,
    }),
    onReportFailure,
  );
  return createJsonOperationTransport(request);
}

export function createBinaryTransportWithResponse(
  response: Response | (() => Response),
  onReportFailure?: (input: ResponseRequestValidationFailureInput) => void,
) {
  const request = createStubResponseRequest(
    async () => ({
      data: typeof response === "function" ? response() : response,
      ok: true as const,
    }),
    onReportFailure,
  );
  return createOperationTransport(request);
}
