import { test } from "bun:test";
import type {
  DocumentEditAttributionResponse,
  ListDocumentEditAttributionRangesResponse,
} from "../response";
import type {
  DocumentAttributionRangesQuery,
  DocumentAttributionRequestHeaders,
} from "./documentAttribution";
import type { operations, paths } from "./generatedOpenApi";
import {
  assertType,
  type IsAssignable,
  type IsEqual,
  type NormalizeWireType,
} from "./openApiTypeAssertions.testUtils";

type GetOperation = operations["documents.attribution.get"];
type GetHeaders = NonNullable<GetOperation["parameters"]["header"]>;
type GetResponse =
  GetOperation["responses"][200]["content"]["application/json"];
type NotModifiedContent = GetOperation["responses"][304]["content"];
type RangesOperation = operations["documents.attribution.ranges.list"];
type RangesQuery = NonNullable<RangesOperation["parameters"]["query"]>;
type RangesResponse =
  RangesOperation["responses"][200]["content"]["application/json"];

test("generated OpenAPI types match document attribution contracts", () => {
  assertType<
    IsEqual<paths["/documents/{documentId}/attribution"]["get"], GetOperation>
  >();
  assertType<
    IsEqual<
      NormalizeWireType<GetHeaders>,
      NormalizeWireType<DocumentAttributionRequestHeaders>
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<GetResponse>,
      NormalizeWireType<DocumentEditAttributionResponse>
    >
  >();
  assertType<IsEqual<NotModifiedContent, undefined>>();
  assertType<
    IsEqual<
      paths["/documents/{documentId}/attribution/ranges"]["get"],
      RangesOperation
    >
  >();
  assertType<IsAssignable<RangesQuery, DocumentAttributionRangesQuery>>();
  assertType<
    IsAssignable<
      NormalizeWireType<RangesResponse>,
      NormalizeWireType<ListDocumentEditAttributionRangesResponse>
    >
  >();
});
