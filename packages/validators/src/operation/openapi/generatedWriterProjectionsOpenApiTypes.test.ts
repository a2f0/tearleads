import { test } from "bun:test";
import type {
  QueryContainerWriterProjectionsWireResponse,
  QueryDocumentWriterProjectionsWireResponse,
} from "../../response";
import {
  assertTypes,
  type PathOperationMatches,
  type ResponseWireAssignable,
} from "./openApiTypeAssertions.testUtils";

test("generated OpenAPI types match writer projection query contracts", () => {
  assertTypes<
    [
      PathOperationMatches<
        "/containers/writer-projections/query",
        "post",
        "containers.writerProjections.query"
      >,
      ResponseWireAssignable<
        "containers.writerProjections.query",
        QueryContainerWriterProjectionsWireResponse
      >,
      PathOperationMatches<
        "/documents/writer-projections/query",
        "post",
        "documents.writerProjections.query"
      >,
      ResponseWireAssignable<
        "documents.writerProjections.query",
        QueryDocumentWriterProjectionsWireResponse
      >,
    ]
  >();
});
