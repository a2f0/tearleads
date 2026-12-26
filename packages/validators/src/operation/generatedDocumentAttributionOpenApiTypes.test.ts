import { test } from "bun:test";
import type {
  DocumentEditAttributionResponse,
  ListDocumentEditAttributionRangesResponse,
} from "../response";
import type {
  DocumentAttributionRangesQuery,
  DocumentAttributionRequestHeaders,
} from "./documentAttribution";
import type { operations } from "./generatedOpenApi";
import {
  assertTypes,
  type IsAssignable,
  type IsEqual,
  type OperationHeaderParams,
  type OperationQueryParams,
  type PathOperationMatches,
  type ResponseWireAssignable,
  type ResponseWireEqual,
  type WireEqual,
} from "./openApiTypeAssertions.testUtils";

test("generated OpenAPI types match document attribution contracts", () => {
  assertTypes<
    [
      PathOperationMatches<
        "/documents/{documentId}/attribution",
        "get",
        "documents.attribution.get"
      >,
      WireEqual<
        OperationHeaderParams<"documents.attribution.get">,
        DocumentAttributionRequestHeaders
      >,
      ResponseWireEqual<
        "documents.attribution.get",
        DocumentEditAttributionResponse
      >,
      IsEqual<
        operations["documents.attribution.get"]["responses"][304]["content"],
        undefined
      >,
      PathOperationMatches<
        "/documents/{documentId}/attribution/ranges",
        "get",
        "documents.attribution.ranges.list"
      >,
      IsAssignable<
        OperationQueryParams<"documents.attribution.ranges.list">,
        DocumentAttributionRangesQuery
      >,
      ResponseWireAssignable<
        "documents.attribution.ranges.list",
        ListDocumentEditAttributionRangesResponse
      >,
    ]
  >();
});
