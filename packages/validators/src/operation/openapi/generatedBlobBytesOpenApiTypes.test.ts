import { test } from "bun:test";
import type { BlobBytesResponseHeaders } from "../blobs/blobBytes";
import type { operations } from "../generatedOpenApi";
import {
  assertTypes,
  type IsEqual,
  type PathOperationMatches,
  type WireEqual,
} from "./openApiTypeAssertions.testUtils";

type GetResponse = operations["blobs.bytes.get"]["responses"][200];

test("generated OpenAPI types match blob byte contracts", () => {
  assertTypes<
    [
      PathOperationMatches<"/blobs/{blobId}/bytes", "get", "blobs.bytes.get">,
      WireEqual<GetResponse["headers"], BlobBytesResponseHeaders>,
      IsEqual<GetResponse["content"]["application/octet-stream"], string>,
    ]
  >();
});
