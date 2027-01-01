import {
  type HttpOperation,
  type JsonOperation,
  type OperationSchemaInput,
  operationRequestPathForInput,
} from "@tearleads/validators/operation";
import {
  additionalOperationSuccessStatuses,
  decodeJsonOperationResponse,
  type JsonOperationResponse,
  type JsonOperationResponseEnvelope,
} from "./operationResponse";
import { requireOperationTransportSurface } from "./operationTransportSurface";
import {
  dataOrNull,
  type OperationResponseRequestFn,
  type RequestResult,
  type RequestResultOptions,
} from "./types";

export interface RuntimeOperationRequestInput {
  readonly body?: unknown;
  readonly headers?: unknown;
  readonly params: unknown;
  readonly query?: unknown;
}

/** The JSON body an operation takes, as an argument; no argument if it takes none. */
export type OperationBodyArguments<Operation> =
  Operation extends Record<"body", infer Schema>
    ? [body: OperationSchemaInput<Extract<Schema, HttpOperation["params"]>>]
    : [];

type SchemaInputProperty<Operation, Key extends "body" | "headers" | "query"> =
  Operation extends Record<Key, infer Schema>
    ? Key extends "headers"
      ? Record<string, never> extends OperationSchemaInput<
          Extract<Schema, HttpOperation["params"]>
        >
        ? {
            readonly [Property in Key]?: OperationSchemaInput<
              Extract<Schema, HttpOperation["params"]>
            >;
          }
        : {
            readonly [Property in Key]: OperationSchemaInput<
              Extract<Schema, HttpOperation["params"]>
            >;
          }
      : {
          readonly [Property in Key]: OperationSchemaInput<
            Extract<Schema, HttpOperation["params"]>
          >;
        }
    : { readonly [Property in Key]?: never };

export type OperationRequestInput<Operation extends HttpOperation> = {
  readonly params: OperationSchemaInput<Operation["params"]>;
} & SchemaInputProperty<Operation, "body"> &
  SchemaInputProperty<Operation, "headers"> &
  SchemaInputProperty<Operation, "query">;

export type JsonOperationRequestInput<Operation extends JsonOperation> =
  OperationRequestInput<Operation>;

/**
 * An operation's input for a caller that sends no headers, so that one the
 * operation declares cannot be given and then left out.
 */
export type HeaderlessOperationInput<Operation extends JsonOperation> =
  JsonOperationRequestInput<Operation> & { readonly headers?: never };

export type { JsonOperationResponseEnvelope } from "./operationResponse";

interface DerivedOperationRequestMetadata {
  readonly headers?: Record<string, string> | undefined;
  readonly method: HttpOperation["method"];
  readonly path: string;
}

interface DerivedOperationRequest extends DerivedOperationRequestMetadata {
  readonly body?: BodyInit | undefined;
}

export interface JsonOperationTransport {
  request<Operation extends JsonOperation>(
    operation: Operation,
    input: JsonOperationRequestInput<Operation>,
    options?: RequestResultOptions,
  ): Promise<JsonOperationResponse<Operation> | null>;
  requestResult<Operation extends JsonOperation>(
    operation: Operation,
    input: JsonOperationRequestInput<Operation>,
    options?: RequestResultOptions,
  ): Promise<RequestResult<JsonOperationResponse<Operation>>>;
  requestResponse<Operation extends JsonOperation>(
    operation: Operation,
    input: JsonOperationRequestInput<Operation>,
    options?: RequestResultOptions,
  ): Promise<JsonOperationResponseEnvelope<Operation> | null>;
  requestResponseResult<Operation extends JsonOperation>(
    operation: Operation,
    input: JsonOperationRequestInput<Operation>,
    options?: RequestResultOptions,
  ): Promise<RequestResult<JsonOperationResponseEnvelope<Operation>>>;
}

function invalidRequest(operation: HttpOperation, component: string): never {
  throw new TypeError(`Invalid ${component} for ${operation.id}`);
}

function requestHeaders(
  operation: HttpOperation,
  input: RuntimeOperationRequestInput,
): Record<string, string> | undefined {
  const supplied = input.headers;
  if (!operation.headers) {
    if (supplied !== undefined) {
      invalidRequest(operation, "request headers");
    }
    return undefined;
  }

  const parsed = operation.headers.safeParse(supplied ?? {});
  if (!parsed.success || typeof parsed.data !== "object" || !parsed.data) {
    invalidRequest(operation, "request headers");
  }

  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(parsed.data)) {
    if (value === undefined) {
      continue;
    }
    if (typeof value !== "string") {
      invalidRequest(operation, `request header "${name}"`);
    }
    headers[name] = value;
  }
  return Object.keys(headers).length === 0 ? undefined : headers;
}

function requestBody(
  operation: HttpOperation,
  input: RuntimeOperationRequestInput,
): string | undefined {
  const supplied = input.body;
  if (!operation.body) {
    if (supplied !== undefined) {
      invalidRequest(operation, "request body");
    }
    return undefined;
  }

  const parsed = operation.body.safeParse(supplied);
  if (!parsed.success) {
    invalidRequest(operation, "request body");
  }
  const encoded = JSON.stringify(parsed.data);
  if (encoded === undefined) {
    invalidRequest(operation, "request body");
  }
  return encoded;
}

export function deriveJsonOperationRequest<Operation extends JsonOperation>(
  operation: Operation,
  input: JsonOperationRequestInput<Operation>,
): DerivedOperationRequest {
  return deriveRuntimeOperationRequest(operation, input);
}

export function deriveRuntimeOperationRequest(
  operation: HttpOperation,
  input: RuntimeOperationRequestInput,
): DerivedOperationRequest {
  const metadata = deriveRuntimeOperationRequestMetadata(operation, input);
  const body = requestBody(operation, input);
  const headers =
    body === undefined && metadata.headers === undefined
      ? undefined
      : {
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...metadata.headers,
        };
  return {
    ...metadata,
    ...(body === undefined ? {} : { body }),
    ...(headers === undefined ? {} : { headers }),
  };
}

function deriveRuntimeOperationRequestMetadata(
  operation: HttpOperation,
  input: RuntimeOperationRequestInput,
): DerivedOperationRequestMetadata {
  const path = operationRequestPathForInput(
    operation,
    input.params,
    input.query,
  );
  const declaredHeaders = requestHeaders(operation, input);
  return {
    ...(declaredHeaders === undefined ? {} : { headers: declaredHeaders }),
    method: operation.method,
    path,
  };
}

function mergeOperationRequestHeaders(
  derived: Record<string, string> | undefined,
  overrides: Record<string, string> | undefined,
): Record<string, string> {
  const merged = { ...derived };
  for (const [name, value] of Object.entries(overrides ?? {})) {
    const normalizedName = name.toLowerCase();
    for (const existingName of Object.keys(merged)) {
      if (existingName.toLowerCase() === normalizedName) {
        delete merged[existingName];
      }
    }
    merged[name] = value;
  }
  return merged;
}

export async function executeOperationRequest<
  TOperation extends HttpOperation,
  TEnvelope,
>(
  responseRequest: OperationResponseRequestFn,
  surface: Parameters<typeof requireOperationTransportSurface>[1],
  operation: TOperation,
  input: RuntimeOperationRequestInput,
  options: RequestResultOptions,
  decode: (
    request: OperationResponseRequestFn,
    operation: TOperation,
    response: Response,
    path: string,
    options: RequestResultOptions,
    session?: AbortSignal,
  ) => Promise<RequestResult<TEnvelope>>,
): Promise<RequestResult<TEnvelope>> {
  requireOperationTransportSurface(operation, surface);
  const derived = deriveRuntimeOperationRequest(operation, input);
  const headers = mergeOperationRequestHeaders(
    derived.headers,
    options.headers,
  );
  const requestOptions =
    Object.keys(headers).length === 0 ? options : { ...options, headers };
  const session = responseRequest.sessionSignal?.();
  const result = await responseRequest(
    derived.path,
    derived.method,
    derived.body,
    requestOptions,
    additionalOperationSuccessStatuses(operation),
    operation,
  );
  if (!result.ok) {
    return result;
  }
  return decode(
    responseRequest,
    operation,
    result.data,
    derived.path,
    options,
    session,
  );
}

export function createJsonOperationTransport(
  responseRequest: OperationResponseRequestFn,
): JsonOperationTransport {
  function requestResponseResult<Operation extends JsonOperation>(
    operation: Operation,
    input: JsonOperationRequestInput<Operation>,
    options?: RequestResultOptions,
  ): Promise<RequestResult<JsonOperationResponseEnvelope<Operation>>>;
  function requestResponseResult(
    operation: JsonOperation,
    input: RuntimeOperationRequestInput,
    options: RequestResultOptions = {},
  ): Promise<RequestResult<unknown>> {
    return executeOperationRequest(
      responseRequest,
      "json",
      operation,
      input,
      options,
      decodeJsonOperationResponse,
    );
  }

  async function requestResult<Operation extends JsonOperation>(
    operation: Operation,
    input: JsonOperationRequestInput<Operation>,
    options?: RequestResultOptions,
  ): Promise<RequestResult<JsonOperationResponse<Operation>>> {
    const result = await requestResponseResult(operation, input, options);
    return result.ok ? { data: result.data.data, ok: true } : result;
  }

  return {
    async request(operation, input, options) {
      return dataOrNull(await requestResult(operation, input, options));
    },
    requestResult,
    async requestResponse(operation, input, options) {
      return dataOrNull(await requestResponseResult(operation, input, options));
    },
    requestResponseResult,
  };
}
