import {
  type HttpOperation,
  type JsonOperation,
  type OperationSchemaOutput,
  operationResponseHeaderNames,
} from "@tearleads/validators/operation";
import {
  readSessionJson,
  requestRetired,
  retiredRequest,
} from "./sessionResponse";
import type {
  OperationResponseRequestFn,
  RequestResult,
  RequestResultOptions,
} from "./types";

export interface JsonResponseOperation extends HttpOperation {
  readonly responseMediaTypes?: Readonly<Record<number, "application/json">>;
}

type BodyResponseStatus<Operation extends JsonResponseOperation> = Extract<
  keyof Operation["responses"],
  number
>;

type EmptyResponseStatus<Operation extends JsonResponseOperation> =
  Operation extends {
    readonly emptyResponseStatuses: readonly (infer Status)[];
  }
    ? Extract<Status, number>
    : never;

type SuccessStatus<Operation extends JsonResponseOperation> =
  BodyResponseStatus<Operation> | EmptyResponseStatus<Operation>;

type ResponseBodyForStatus<
  Operation extends JsonResponseOperation,
  Status extends number,
> = Status extends keyof Operation["responses"]
  ? OperationSchemaOutput<
      Extract<Operation["responses"][Status], HttpOperation["params"]>
    >
  : undefined;

export type OperationResponseHeadersForStatus<
  Operation extends HttpOperation,
  Status extends number,
> = Operation extends {
  readonly responseHeaders: infer Headers extends Readonly<
    Record<number, HttpOperation["params"]>
  >;
}
  ? Status extends keyof Headers
    ? OperationSchemaOutput<Extract<Headers[Status], HttpOperation["params"]>>
    : undefined
  : undefined;

export type JsonOperationResponseEnvelope<
  Operation extends JsonResponseOperation,
> = {
  [Status in SuccessStatus<Operation>]: {
    readonly data: ResponseBodyForStatus<Operation, Status>;
    readonly headers: OperationResponseHeadersForStatus<Operation, Status>;
    readonly status: Status;
  };
}[SuccessStatus<Operation>];

export type JsonOperationResponse<Operation extends JsonResponseOperation> = {
  [Status in SuccessStatus<Operation>]: ResponseBodyForStatus<
    Operation,
    Status
  >;
}[SuccessStatus<Operation>];

/** A JSON operation that answers a success with its 200 body. */
export type OkJsonOperation = JsonOperation & {
  readonly responses: { readonly 200: HttpOperation["params"] };
};

export type OkResponse<Operation extends OkJsonOperation> =
  OperationSchemaOutput<Operation["responses"][200]>;

/** Accepts exactly what the operation answers with a 200. */
export function okResponseGuard<Operation extends OkJsonOperation>(
  operation: Operation,
) {
  return (value: unknown): value is OkResponse<Operation> =>
    operation.responses[200].safeParse(value).success;
}

export function additionalOperationSuccessStatuses(
  operation: HttpOperation,
): readonly number[] {
  return [
    ...Object.keys(operation.responses).map(Number),
    ...(operation.emptyResponseStatuses ?? []),
  ].filter((status) => status < 200 || status >= 300);
}

interface RuntimeJsonOperationResponseEnvelope {
  readonly data: unknown;
  readonly headers: unknown;
  readonly status: number;
}

function operationResponseFailure(
  request: OperationResponseRequestFn,
  operation: HttpOperation,
  response: Response,
  path: string,
  options: RequestResultOptions,
  message: string,
) {
  void response.body?.cancel().catch(() => {});
  return request.reportFailure({
    kind: "shape",
    message,
    method: operation.method,
    operation,
    options,
    path,
    status: response.status,
    statusText: response.statusText,
  });
}

function decodeOperationResponseHeaders(
  operation: HttpOperation,
  response: Response,
): { readonly data: unknown; readonly ok: true } | { readonly ok: false } {
  const schema = operation.responseHeaders?.[response.status];
  if (!schema) {
    return { data: undefined, ok: true };
  }

  const values: Record<string, string> = {};
  for (const name of operationResponseHeaderNames(operation, response.status)) {
    const value = response.headers.get(name);
    if (value !== null) {
      values[name] = value;
    }
  }

  const parsed = schema.safeParse(values);
  return parsed.success ? { data: parsed.data, ok: true } : { ok: false };
}

export function prepareOperationResponse(
  request: OperationResponseRequestFn,
  operation: HttpOperation,
  response: Response,
  path: string,
  rawOptions: RequestResultOptions,
  session: AbortSignal | undefined,
  invalidStatusMessage: () => string | null,
):
  | {
      readonly headers: unknown;
      readonly ok: true;
      readonly options: RequestResultOptions;
    }
  | { readonly ok: false; readonly result: RequestResult<never> } {
  const options =
    request.optionsFor?.(rawOptions, operation, "response") ?? rawOptions;
  if (requestRetired(session, options)) {
    void response.body?.cancel().catch(() => {});
    return { ok: false, result: retiredRequest(operation.method, path) };
  }
  const statusError = invalidStatusMessage();
  if (statusError !== null) {
    return {
      ok: false,
      result: operationResponseFailure(
        request,
        operation,
        response,
        path,
        options,
        statusError,
      ),
    };
  }
  const headers = decodeOperationResponseHeaders(operation, response);
  if (!headers.ok) {
    return {
      ok: false,
      result: operationResponseFailure(
        request,
        operation,
        response,
        path,
        options,
        `Invalid response headers for ${path}`,
      ),
    };
  }
  return { headers: headers.data, ok: true, options };
}

export async function decodeJsonOperationResponse(
  request: OperationResponseRequestFn,
  operation: JsonResponseOperation,
  response: Response,
  path: string,
  rawOptions: RequestResultOptions,
  session?: AbortSignal,
): Promise<RequestResult<RuntimeJsonOperationResponseEnvelope>> {
  const schema = operation.responses[response.status];
  const isEmpty =
    operation.emptyResponseStatuses?.includes(response.status) ?? false;
  const prepared = prepareOperationResponse(
    request,
    operation,
    response,
    path,
    rawOptions,
    session,
    () =>
      !schema && !isEmpty
        ? `Invalid response status ${response.status} for ${path}`
        : null,
  );
  if (!prepared.ok) {
    return prepared.result;
  }
  const { headers, options } = prepared;

  let data: unknown;
  if (!isEmpty && schema) {
    const result = await readSessionJson(
      request,
      response,
      operation.method,
      path,
      options,
      session,
      operation,
    );
    if (requestRetired(session, options))
      return retiredRequest(operation.method, path);
    if (!result.ok) return result;
    const parsed = schema.safeParse(result.data);
    if (!parsed.success) {
      return operationResponseFailure(
        request,
        operation,
        response,
        path,
        options,
        `Invalid response shape for ${path}`,
      );
    }
    data = parsed.data;
  }

  return {
    data: { data, headers, status: response.status },
    ok: true,
  };
}
