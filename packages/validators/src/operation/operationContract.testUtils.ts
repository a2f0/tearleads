import { expect } from "bun:test";
import type { z } from "zod";
import {
  ErrorResponseSchema,
  PaymentRequiredErrorResponseSchema,
  SessionFailureResponseSchema,
} from "../response";
import type { HttpOperationMediaType } from "./definition";
import { openApiDocument } from "./openapi/openApi";

type HttpMethod = "DELETE" | "GET" | "PATCH" | "POST" | "PUT";
type OpenApiMethod = "delete" | "get" | "patch" | "post" | "put";

type OpenApiContentView = Readonly<
  Partial<
    Record<
      HttpOperationMediaType,
      { readonly schema: z.core.JSONSchema.BaseSchema }
    >
  >
>;

export interface OpenApiOperationView {
  readonly operationId: string;
  readonly parameters: readonly object[];
  readonly requestBody?: {
    readonly content: OpenApiContentView;
    readonly required: true;
  };
  readonly responses: Readonly<
    Record<
      string,
      {
        readonly content?: OpenApiContentView;
        readonly description: string;
        readonly headers?: Readonly<Record<string, object>>;
      }
    >
  >;
  readonly security: readonly object[];
  readonly "x-tearleads-runtime-refinements"?: readonly object[];
}

function buildFailureResponses(
  statuses: readonly number[],
  defaults: Readonly<Record<number, unknown>>,
  overrides: Readonly<Record<number, unknown>>,
): Record<number, unknown> {
  const statusSet = new Set(statuses);
  for (const statusKey of Object.keys(overrides)) {
    if (!statusSet.has(Number(statusKey))) {
      throw new Error(
        `Failure override status ${statusKey} is not in failureStatuses [${statuses.join(", ")}]`,
      );
    }
  }
  return Object.fromEntries(
    statuses.map((status) => [
      status,
      overrides[status] ?? defaults[status] ?? ErrorResponseSchema,
    ]),
  );
}

export function sessionFailureResponses(
  statuses: readonly number[],
  overrides: Readonly<Record<number, unknown>> = {},
): Record<number, unknown> {
  return buildFailureResponses(
    statuses,
    {
      401: SessionFailureResponseSchema,
      402: PaymentRequiredErrorResponseSchema,
    },
    overrides,
  );
}

function publicFailureResponses(
  statuses: readonly number[],
  overrides: Readonly<Record<number, unknown>> = {},
): Record<number, unknown> {
  return buildFailureResponses(statuses, {}, overrides);
}

export type OperationContractRow = readonly [
  operation: { readonly failureResponses: unknown },
  id: string,
  method: HttpMethod,
  failureStatuses: readonly number[],
  contract: Readonly<Record<string, unknown>>,
  failureOverrides?: Readonly<Record<number, unknown>>,
];

function createAuthContractAsserter(
  auth: "none" | "session",
  buildFailures: (
    statuses: readonly number[],
    overrides?: Readonly<Record<number, unknown>>,
  ) => Record<number, unknown>,
) {
  return (
    operation: { readonly failureResponses: unknown },
    id: string,
    method: HttpMethod,
    failureStatuses: readonly number[],
    contract: Readonly<Record<string, unknown>>,
    failureOverrides: Readonly<Record<number, unknown>> = {},
  ): void => {
    expect(operation).toMatchObject({
      auth,
      failureStatuses,
      id,
      method,
      ...contract,
    });
    expect(operation.failureResponses).toEqual(
      buildFailures(failureStatuses, failureOverrides),
    );
  };
}

export const expectSessionContract = createAuthContractAsserter(
  "session",
  sessionFailureResponses,
);

export const expectPublicContract = createAuthContractAsserter(
  "none",
  publicFailureResponses,
);

export function expectSessionContracts(
  rows: readonly OperationContractRow[],
): void {
  for (const row of rows) expectSessionContract(...row);
}

export function expectPublicContracts(
  rows: readonly OperationContractRow[],
): void {
  for (const row of rows) expectPublicContract(...row);
}

export function expectStringPathParam(
  schema: { safeParse(value: unknown): { readonly success: boolean } },
  paramName: string,
  validSample: string,
): void {
  expect(schema.safeParse({ [paramName]: validSample }).success).toBe(true);
  expect(schema.safeParse({ [paramName]: 1 }).success).toBe(false);
}

export function requireOpenApiOperation(
  path: string,
  method: OpenApiMethod,
): OpenApiOperationView {
  const operation = openApiDocument.paths[path]?.[method];
  if (operation === undefined) {
    throw new Error(
      `OpenAPI operation ${method.toUpperCase()} ${path} is missing`,
    );
  }
  return operation;
}

export function expectOpenApiOperationContract(
  operation: OpenApiOperationView,
  expected: {
    readonly operationId: string;
    readonly responses: readonly string[];
    readonly parameters?: readonly object[];
    readonly parameterMatches?: readonly Record<string, unknown>[];
    readonly security?: readonly object[];
    readonly runtimeRefinements?: readonly object[] | undefined;
  },
): void {
  expect(operation.operationId).toBe(expected.operationId);
  expect(Object.keys(operation.responses)).toEqual([...expected.responses]);
  if (expected.parameters !== undefined) {
    expect(operation.parameters).toEqual(expected.parameters);
  }
  if (expected.parameterMatches !== undefined) {
    expect(operation.parameters).toHaveLength(expected.parameterMatches.length);
    for (const [index, matcher] of expected.parameterMatches.entries()) {
      expect(operation.parameters[index]).toMatchObject(matcher);
    }
  }
  if (expected.security !== undefined) {
    expect(operation.security).toEqual(expected.security);
  }
  if ("runtimeRefinements" in expected) {
    expect(operation["x-tearleads-runtime-refinements"]).toEqual(
      expected.runtimeRefinements,
    );
  }
}

export function expectOrganizationProvisioningOpenApiFields(
  operation: OpenApiOperationView,
): void {
  const requestRequired =
    operation.requestBody?.content["application/json"]?.schema.required;
  expect(requestRequired).toContain("initialRootContainer");
  expect(requestRequired).toContain("initialRootMetadataDocument");
  expect(requestRequired).toContain("initialOrganizationMetadataContainer");
  expect(requestRequired).not.toContain("initialOrganizationProfileDocument");

  const responseRequired =
    operation.responses["200"]?.content?.["application/json"]?.schema.required;
  expect(responseRequired).toContain("organizationMetadataContainer");
  expect(responseRequired).toContain("organizationMetadataContainerId");
  expect(responseRequired).not.toContain("organizationProfileDocument");
}
