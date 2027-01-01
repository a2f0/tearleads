import type { HttpOperation } from "@tearleads/validators/operation";
import {
  type OperationResponseHeadersForStatus,
  prepareOperationResponse,
} from "./operationResponse";
import {
  executeOperationRequest,
  type OperationRequestInput,
  type RuntimeOperationRequestInput,
} from "./operationTransport";
import type {
  OperationResponseRequestFn,
  RequestResult,
  RequestResultOptions,
} from "./types";

export interface BinaryResponseOperation extends HttpOperation {
  readonly requestMediaType?: "application/json";
  readonly responseMediaTypes: Readonly<
    Record<number, "application/octet-stream">
  >;
}

type BinaryResponseStatus<Operation extends BinaryResponseOperation> = Extract<
  keyof Operation["responses"],
  number
>;

export type BinaryOperationResponseEnvelope<
  Operation extends BinaryResponseOperation,
> = {
  [Status in BinaryResponseStatus<Operation>]: {
    readonly headers: OperationResponseHeadersForStatus<Operation, Status>;
    readonly response: Response;
    readonly status: Status;
  };
}[BinaryResponseStatus<Operation>];

interface RuntimeBinaryOperationResponseEnvelope {
  readonly headers: unknown;
  readonly response: Response;
  readonly status: number;
}

export interface BinaryResponseOperationTransport {
  requestBinaryResponse<Operation extends BinaryResponseOperation>(
    operation: Operation,
    input: OperationRequestInput<Operation>,
    options?: RequestResultOptions,
  ): Promise<BinaryOperationResponseEnvelope<Operation> | null>;
  requestBinaryResponseResult<Operation extends BinaryResponseOperation>(
    operation: Operation,
    input: OperationRequestInput<Operation>,
    options?: RequestResultOptions,
  ): Promise<RequestResult<BinaryOperationResponseEnvelope<Operation>>>;
}

async function decodeBinaryOperationResponse(
  request: OperationResponseRequestFn,
  operation: BinaryResponseOperation,
  response: Response,
  path: string,
  options: RequestResultOptions,
  session?: AbortSignal,
): Promise<RequestResult<RuntimeBinaryOperationResponseEnvelope>> {
  const prepared = prepareOperationResponse(
    request,
    operation,
    response,
    path,
    options,
    session,
    () =>
      !operation.responses[response.status] ||
      operation.responseMediaTypes[response.status] !==
        "application/octet-stream"
        ? `Invalid binary response status ${response.status} for ${path}`
        : null,
  );
  if (!prepared.ok) {
    return prepared.result;
  }
  return {
    data: {
      headers: prepared.headers,
      response,
      status: response.status,
    },
    ok: true,
  };
}

export function createBinaryResponseOperationTransport(
  responseRequest: OperationResponseRequestFn,
): BinaryResponseOperationTransport {
  function requestBinaryResponseResult<
    Operation extends BinaryResponseOperation,
  >(
    operation: Operation,
    input: OperationRequestInput<Operation>,
    options?: RequestResultOptions,
  ): Promise<RequestResult<BinaryOperationResponseEnvelope<Operation>>>;
  function requestBinaryResponseResult(
    operation: BinaryResponseOperation,
    input: RuntimeOperationRequestInput,
    options: RequestResultOptions = {},
  ): Promise<RequestResult<RuntimeBinaryOperationResponseEnvelope>> {
    return executeOperationRequest(
      responseRequest,
      "binaryResponse",
      operation,
      input,
      options,
      decodeBinaryOperationResponse,
    );
  }

  return {
    async requestBinaryResponse(operation, input, options) {
      const result = await requestBinaryResponseResult(
        operation,
        input,
        options,
      );
      return result.ok ? result.data : null;
    },
    requestBinaryResponseResult,
  };
}
