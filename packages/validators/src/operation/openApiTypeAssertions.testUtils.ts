/**
 * Shared compile-time type assertion utilities for OpenAPI contract tests in
 * `packages/validators/src/operation`.
 */

import type { operations, paths } from "./generatedOpenApi";

type MissingContract<Label extends string> = {
  readonly __missingContract: Label;
};

export type OperationId = keyof operations;

export type IsAssignable<Source, Target> = [Source] extends [Target]
  ? true
  : false;

export type IsEqual<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends <
    Value,
  >() => Value extends Right ? 1 : 2
    ? (<Value>() => Value extends Right ? 1 : 2) extends <
        Value,
      >() => Value extends Left ? 1 : 2
      ? true
      : false
    : false;

export type IsNotEqual<Left, Right> =
  IsEqual<Left, Right> extends false ? true : false;

export type WithoutIndexSignatures<Value> = {
  [Key in keyof Value as string extends Key
    ? never
    : number extends Key
      ? never
      : symbol extends Key
        ? never
        : Key]: Value[Key];
};

export type NormalizeWireType<Value> = Value extends readonly (infer Item)[]
  ? NormalizeWireType<Item>[]
  : Value extends object
    ? {
        [Key in keyof WithoutIndexSignatures<Value>]: NormalizeWireType<
          Exclude<WithoutIndexSignatures<Value>[Key], undefined>
        >;
      }
    : Value;

export type JsonRequest<Operation extends { requestBody: unknown }> =
  Operation["requestBody"] extends {
    content: { "application/json": infer Body };
  }
    ? Body
    : never;

export type JsonResponse<
  Operation extends { responses: unknown },
  Status extends keyof Operation["responses"],
> = Operation["responses"][Status] extends {
  content: { "application/json": infer Body };
}
  ? Body
  : never;

export type OperationJsonRequest<Id extends OperationId> =
  operations[Id] extends {
    requestBody: { content: { "application/json": infer Body } };
  }
    ? Body
    : MissingContract<"requestBody">;

export type OperationJsonResponse<
  Id extends OperationId,
  Status extends keyof operations[Id]["responses"] = 200 &
    keyof operations[Id]["responses"],
> = operations[Id]["responses"][Status] extends {
  content: { "application/json": infer Body };
}
  ? Body
  : MissingContract<"response">;

export type OperationPathParams<Id extends OperationId> =
  operations[Id] extends { parameters: { path: infer Params } }
    ? [NonNullable<Params>] extends [never]
      ? MissingContract<"pathParams">
      : Params
    : MissingContract<"pathParams">;

export type OperationQueryParams<Id extends OperationId> =
  operations[Id] extends { parameters: { query?: infer Query } }
    ? [NonNullable<Query>] extends [never]
      ? MissingContract<"query">
      : NonNullable<Query>
    : MissingContract<"query">;

export type OperationHeaderParams<Id extends OperationId> =
  operations[Id] extends { parameters: { header?: infer Headers } }
    ? [NonNullable<Headers>] extends [never]
      ? MissingContract<"header">
      : NonNullable<Headers>
    : MissingContract<"header">;

export type PathOperationMatches<
  Path extends keyof paths,
  Method extends keyof paths[Path],
  Id extends OperationId,
> = IsEqual<paths[Path][Method], operations[Id]>;

export type WireEqual<Left, Right> = IsEqual<
  NormalizeWireType<Left>,
  NormalizeWireType<Right>
>;

export type WireAssignable<Source, Target> = IsAssignable<
  NormalizeWireType<Source>,
  NormalizeWireType<Target>
>;

export type RequestWireEqual<Id extends OperationId, Expected> = WireEqual<
  OperationJsonRequest<Id>,
  Expected
>;

export type RequestWireAssignable<
  Id extends OperationId,
  Expected,
> = WireAssignable<OperationJsonRequest<Id>, Expected>;

export type ResponseWireEqual<
  Id extends OperationId,
  Expected,
  Status extends keyof operations[Id]["responses"] = 200 &
    keyof operations[Id]["responses"],
> = WireEqual<OperationJsonResponse<Id, Status>, Expected>;

export type ResponseWireAssignable<
  Id extends OperationId,
  Expected,
  Status extends keyof operations[Id]["responses"] = 200 &
    keyof operations[Id]["responses"],
> = WireAssignable<OperationJsonResponse<Id, Status>, Expected>;

type AllTrue<Checks extends readonly boolean[]> = Checks extends readonly true[]
  ? true
  : false;

export type PathResponseWireEqual<
  Path extends keyof paths,
  Method extends keyof paths[Path],
  Id extends OperationId,
  Expected,
> = AllTrue<
  [PathOperationMatches<Path, Method, Id>, ResponseWireEqual<Id, Expected>]
>;

export type PathRequestResponseWireEqual<
  Path extends keyof paths,
  Method extends keyof paths[Path],
  Id extends OperationId,
  ExpectedRequest,
  ExpectedResponse,
> = AllTrue<
  [
    PathOperationMatches<Path, Method, Id>,
    RequestWireEqual<Id, ExpectedRequest>,
    ResponseWireEqual<Id, ExpectedResponse>,
  ]
>;

export type PathRequestResponseWireAssignable<
  Path extends keyof paths,
  Method extends keyof paths[Path],
  Id extends OperationId,
  ExpectedRequest,
  ExpectedResponse,
> = AllTrue<
  [
    PathOperationMatches<Path, Method, Id>,
    RequestWireAssignable<Id, ExpectedRequest>,
    ResponseWireAssignable<Id, ExpectedResponse>,
  ]
>;

export function assertType<Condition extends true>(
  _condition?: Condition,
): void {}

export function assertTypes<Checks extends readonly true[]>(
  _checks?: Checks,
): void {}
