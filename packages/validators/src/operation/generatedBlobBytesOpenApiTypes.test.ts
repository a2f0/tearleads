import { test } from "bun:test";
import type { BlobBytesResponseHeaders } from "./blobBytes";
import type { operations, paths } from "./generatedOpenApi";
import {
  assertType,
  type IsEqual,
  type NormalizeWireType,
} from "./openApiTypeAssertions.testUtils";

type GetOperation = operations["blobs.bytes.get"];
type GetHeaders = GetOperation["responses"][200]["headers"];
type GetBody =
  GetOperation["responses"][200]["content"]["application/octet-stream"];

test("generated OpenAPI types match blob byte contracts", () => {
  assertType<IsEqual<paths["/blobs/{blobId}/bytes"]["get"], GetOperation>>();
  assertType<
    IsEqual<
      NormalizeWireType<GetHeaders>,
      NormalizeWireType<BlobBytesResponseHeaders>
    >
  >();
  assertType<IsEqual<GetBody, string>>();
});
