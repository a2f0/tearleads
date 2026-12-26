/**
 * Shared compile-time type assertion utilities for OpenAPI contract tests in
 * `packages/validators/src/operation`.
 */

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

export function assertType<Condition extends true>(
  _condition?: Condition,
): void {}
