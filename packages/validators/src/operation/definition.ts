import type { z } from "zod";
import { isPlainObject } from "../isPlainObject";
import { SessionFailureResponseSchema } from "../response/auth/sessionFailure";
import { PaymentRequiredErrorResponseSchema } from "../response/billing/organizationBilling";
import { ErrorResponseSchema } from "../response/error";

export type HttpOperationMethod = "DELETE" | "GET" | "PATCH" | "POST" | "PUT";
export type JsonOperationMethod = HttpOperationMethod;
export type HttpOperationMediaType =
  "application/json" | "application/octet-stream";

export interface RuntimeRefinement {
  readonly description: string;
  readonly id: string;
}

export interface HttpOperation {
  readonly auth: "none" | "session";
  readonly body?: z.ZodType;
  /**
   * One to three plain sentences for a reader who has never seen the code:
   * what the operation does and why a client calls it, who may call it, and
   * the failure or idempotency behavior a caller must know. The OpenAPI
   * operation description; do not repeat the summary.
   */
  readonly description: string;
  readonly emptyResponseStatuses?: readonly number[];
  readonly failureResponses?: Readonly<Record<number, z.ZodType>>;
  readonly failureStatuses: readonly number[];
  readonly headers?: z.ZodType;
  readonly id: string;
  readonly method: HttpOperationMethod;
  readonly params: z.ZodType;
  readonly path: `/${string}`;
  readonly query?: z.ZodType;
  readonly requestMediaType?: HttpOperationMediaType;
  readonly responseHeaders?: Readonly<Record<number, z.ZodType>>;
  readonly responseMediaTypes?: Readonly<
    Record<number, HttpOperationMediaType>
  >;
  readonly responseDescriptions?: Readonly<Record<number, string>>;
  readonly responses: Readonly<Record<number, z.ZodType>>;
  readonly runtimeRefinements?: readonly RuntimeRefinement[];
  /** One-line, human-readable purpose; the OpenAPI operation summary. */
  readonly summary: string;
}

export interface JsonOperation extends HttpOperation {
  readonly requestMediaType?: "application/json";
  readonly responseMediaTypes?: Readonly<Record<number, "application/json">>;
}

export type OperationSchemaInput<Schema extends z.ZodType> = z.input<Schema>;
export type OperationSchemaOutput<Schema extends z.ZodType> = z.output<Schema>;

type OperationWithGlobalServiceUnavailable<Operation extends HttpOperation> =
  Omit<Operation, "failureResponses" | "failureStatuses"> & {
    readonly failureResponses: (Operation["failureResponses"] extends Readonly<
      Record<number, z.ZodType>
    >
      ? Operation["failureResponses"]
      : object) & { readonly 503: typeof ErrorResponseSchema };
    readonly failureStatuses:
      | Operation["failureStatuses"]
      | readonly [...Operation["failureStatuses"], 503];
  };

// The API's outer error boundary maps transient database failures to this
// envelope before any route-specific handler can respond. Keep it in the
// operation constructor so every routed contract and client decoder agrees.
function withGlobalServiceUnavailable<const Operation extends HttpOperation>(
  operation: Operation,
): OperationWithGlobalServiceUnavailable<Operation>;
function withGlobalServiceUnavailable(
  operation: HttpOperation,
): OperationWithGlobalServiceUnavailable<HttpOperation> {
  return {
    ...operation,
    failureResponses: {
      503: ErrorResponseSchema,
      ...operation.failureResponses,
    },
    failureStatuses: operation.failureStatuses.includes(503)
      ? operation.failureStatuses
      : [...operation.failureStatuses, 503],
  };
}

export function defineHttpOperation<const Operation extends HttpOperation>(
  operation: Operation,
): OperationWithGlobalServiceUnavailable<Operation> {
  return withGlobalServiceUnavailable(operation);
}

export function defineJsonOperation<const Operation extends JsonOperation>(
  operation: Operation,
): OperationWithGlobalServiceUnavailable<Operation> {
  return withGlobalServiceUnavailable(operation);
}

type ConventionalFailureResponse<Status extends number> = Status extends 401
  ? typeof SessionFailureResponseSchema
  : Status extends 402
    ? typeof PaymentRequiredErrorResponseSchema
    : typeof ErrorResponseSchema;

function conventionalFailureResponse(status: number): z.ZodType {
  if (status === 401) {
    return SessionFailureResponseSchema;
  }
  if (status === 402) {
    return PaymentRequiredErrorResponseSchema;
  }
  return ErrorResponseSchema;
}

type FailureResponseOverrides<Statuses extends readonly number[]> = {
  readonly [Status in Statuses[number]]?: z.ZodType;
};

type OperationFailures<
  Statuses extends readonly number[],
  Overrides extends FailureResponseOverrides<Statuses>,
> = {
  readonly failureResponses: {
    readonly [Status in Statuses[number]]: Status extends keyof Overrides
      ? Overrides[Status]
      : ConventionalFailureResponse<Status>;
  };
  readonly failureStatuses: Statuses;
};

/**
 * Builds an operation's `failureStatuses` and the body each declares: a 401 is
 * a session failure, a 402 a payment refusal, and any other status the generic
 * error envelope unless `overrides` names its schema.
 */
export function operationFailures<
  const Statuses extends readonly number[],
  const Overrides extends FailureResponseOverrides<Statuses> = Record<
    never,
    never
  >,
>(
  failureStatuses: Statuses,
  overrides?: Overrides,
): OperationFailures<Statuses, Overrides>;
export function operationFailures(
  failureStatuses: readonly number[],
  overrides: Readonly<Record<number, z.ZodType>> = {},
): Pick<HttpOperation, "failureResponses" | "failureStatuses"> {
  for (const status of Object.keys(overrides)) {
    if (!failureStatuses.includes(Number(status))) {
      throw new Error(
        `An override names failure status ${status}, which is not listed`,
      );
    }
  }
  const failureResponses: Record<number, z.ZodType> = {};
  for (const status of failureStatuses) {
    failureResponses[status] = conventionalFailureResponse(status);
  }
  return {
    failureResponses: { ...failureResponses, ...overrides },
    failureStatuses,
  };
}

const PATH_PARAMETER_PATTERN = /\{([^/{}]+)\}/g;

export function operationRoutePath(
  operation: Pick<HttpOperation, "path">,
): string {
  return operation.path.replace(PATH_PARAMETER_PATTERN, ":$1");
}

export function operationRequestPath<
  Operation extends Pick<HttpOperation, "id" | "params" | "path">,
>(operation: Operation, params: z.input<Operation["params"]>): string {
  const result = operation.params.safeParse(params);
  if (!result.success) {
    throw new TypeError(`Invalid path parameters for ${operation.id}`);
  }
  const values = result.data;
  if (!isPlainObject(values)) {
    throw new TypeError(`Invalid path parameters for ${operation.id}`);
  }

  return operation.path.replace(PATH_PARAMETER_PATTERN, (_, name: string) => {
    const value = values[name];
    if (typeof value !== "string" && typeof value !== "number") {
      throw new TypeError(
        `Invalid path parameter "${name}" for ${operation.id}`,
      );
    }

    return encodeURIComponent(String(value));
  });
}

export function operationRequestPathWithQuery<
  QuerySchema extends z.ZodType,
  Operation extends Pick<HttpOperation, "id" | "params" | "path"> & {
    readonly query: QuerySchema;
  },
>(
  operation: Operation,
  params: z.input<Operation["params"]>,
  query: z.input<QuerySchema>,
): string {
  const path = operationRequestPath(operation, params);
  return appendOperationQuery(operation.id, operation.query, path, query);
}

export function operationRequestPathForInput<
  Operation extends Pick<HttpOperation, "id" | "params" | "path" | "query">,
>(
  operation: Operation,
  params: z.input<Operation["params"]>,
  query: unknown,
): string {
  const path = operationRequestPath(operation, params);
  if (!operation.query) {
    if (query !== undefined) {
      throw new TypeError(`Invalid query parameters for ${operation.id}`);
    }
    return path;
  }

  return appendOperationQuery(operation.id, operation.query, path, query);
}

function appendOperationQuery(
  operationId: string,
  querySchema: NonNullable<HttpOperation["query"]>,
  path: string,
  query: unknown,
): string {
  const result = querySchema.safeParse(query);
  if (!result.success || !isPlainObject(result.data)) {
    throw new TypeError(`Invalid query parameters for ${operationId}`);
  }

  const searchParams = new URLSearchParams();
  for (const [name, value] of Object.entries(result.data)) {
    if (value === undefined) {
      continue;
    }
    if (
      typeof value !== "string" &&
      typeof value !== "number" &&
      typeof value !== "boolean"
    ) {
      throw new TypeError(
        `Invalid query parameter "${name}" for ${operationId}`,
      );
    }
    searchParams.set(name, String(value));
  }

  const queryString = searchParams.toString();
  return queryString.length === 0 ? path : `${path}?${queryString}`;
}
