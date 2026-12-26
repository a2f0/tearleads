import { test } from "bun:test";
import type {
  QueryContainerWriterProjectionsWireResponse,
  QueryDocumentWriterProjectionsWireResponse,
} from "../response";
import type { operations, paths } from "./generatedOpenApi";
import {
  assertType,
  type IsAssignable,
  type IsEqual,
  type NormalizeWireType,
} from "./openApiTypeAssertions.testUtils";

type ContainerQueryOperation = operations["containers.writerProjections.query"];
type ContainerQueryResponse =
  ContainerQueryOperation["responses"][200]["content"]["application/json"];
type DocumentQueryOperation = operations["documents.writerProjections.query"];
type DocumentQueryResponse =
  DocumentQueryOperation["responses"][200]["content"]["application/json"];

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
