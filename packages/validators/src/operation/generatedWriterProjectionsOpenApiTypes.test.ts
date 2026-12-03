import { test } from "bun:test";
import type {
  QueryContainerWriterProjectionsWireResponse,
  QueryDocumentWriterProjectionsWireResponse,
} from "../response";
import type { operations, paths } from "./generatedOpenApi";

type IsEqual<Left, Right> =
  (<Value>() => Value extends Left ? 1 : 2) extends <
    Value,
  >() => Value extends Right ? 1 : 2
    ? (<Value>() => Value extends Right ? 1 : 2) extends <
        Value,
      >() => Value extends Left ? 1 : 2
      ? true
      : false
    : false;
type IsAssignable<Source, Target> = [Source] extends [Target] ? true : false;
type WithoutIndexSignatures<Value> = {
  [Key in keyof Value as string extends Key
    ? never
    : number extends Key
      ? never
      : symbol extends Key
        ? never
        : Key]: Value[Key];
};
type NormalizeWireType<Value> = Value extends readonly (infer Item)[]
  ? NormalizeWireType<Item>[]
  : Value extends object
    ? {
        [Key in keyof WithoutIndexSignatures<Value>]: NormalizeWireType<
          Exclude<WithoutIndexSignatures<Value>[Key], undefined>
        >;
      }
    : Value;

type ContainerQueryOperation = operations["containers.writerProjections.query"];
type ContainerQueryResponse =
  ContainerQueryOperation["responses"][200]["content"]["application/json"];
type DocumentQueryOperation = operations["documents.writerProjections.query"];
type DocumentQueryResponse =
  DocumentQueryOperation["responses"][200]["content"]["application/json"];

function assertType<Condition extends true>(_condition?: Condition): void {}

test("generated OpenAPI types match writer projection query contracts", () => {
  assertType<
    IsEqual<
      paths["/containers/writer-projections/query"]["post"],
      ContainerQueryOperation
    >
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<ContainerQueryResponse>,
      NormalizeWireType<QueryContainerWriterProjectionsWireResponse>
    >
  >();
  assertType<
    IsEqual<
      paths["/documents/writer-projections/query"]["post"],
      DocumentQueryOperation
    >
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<DocumentQueryResponse>,
      NormalizeWireType<QueryDocumentWriterProjectionsWireResponse>
    >
  >();
});
