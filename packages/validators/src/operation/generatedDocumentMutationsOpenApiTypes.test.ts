import { test } from "bun:test";
import type {
  DocumentCreateRequest,
  DocumentLinkSetMutationRequest,
  DocumentPurgeRequest,
} from "../request";
import type {
  DocumentCreateResponse,
  DocumentLinkSetMutationResponse,
  DocumentPurgeProofResponse,
  DocumentPurgeResponse,
} from "../response";
import type { operations, paths } from "./generatedOpenApi";
import {
  assertType,
  type IsAssignable,
  type IsEqual,
  type NormalizeWireType,
} from "./openApiTypeAssertions.testUtils";

type CreateOperation = operations["documents.create"];
type CreateRequest =
  CreateOperation["requestBody"]["content"]["application/json"];
type CreateResponse =
  CreateOperation["responses"][200]["content"]["application/json"];
type LinkOperation = operations["documents.link"];
type LinkRequest = LinkOperation["requestBody"]["content"]["application/json"];
type LinkResponse =
  LinkOperation["responses"][200]["content"]["application/json"];
type PurgeOperation = operations["documents.purge"];
type PurgeRequest =
  PurgeOperation["requestBody"]["content"]["application/json"];
type PurgeResponse =
  PurgeOperation["responses"][200]["content"]["application/json"];
type PurgeProofOperation = operations["documents.purgeProof"];
type PurgeProofResponse =
  PurgeProofOperation["responses"][200]["content"]["application/json"];

test("generated OpenAPI types match document mutation contracts", () => {
  assertType<IsEqual<paths["/documents"]["post"], CreateOperation>>();
  assertType<
    IsAssignable<
      NormalizeWireType<CreateRequest>,
      NormalizeWireType<DocumentCreateRequest>
    >
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<CreateResponse>,
      NormalizeWireType<DocumentCreateResponse>
    >
  >();

  assertType<
    IsEqual<paths["/documents/{documentId}/link"]["post"], LinkOperation>
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<LinkRequest>,
      NormalizeWireType<DocumentLinkSetMutationRequest>
    >
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<LinkResponse>,
      NormalizeWireType<DocumentLinkSetMutationResponse>
    >
  >();
  assertType<
    IsEqual<
      paths["/documents/{documentId}/unlink"]["post"],
      operations["documents.unlink"]
    >
  >();

  assertType<
    IsEqual<paths["/documents/{documentId}/purge"]["post"], PurgeOperation>
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<PurgeRequest>,
      NormalizeWireType<DocumentPurgeRequest>
    >
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<PurgeResponse>,
      NormalizeWireType<DocumentPurgeResponse>
    >
  >();
  assertType<
    IsEqual<paths["/documents/{documentId}/purge"]["get"], PurgeProofOperation>
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<PurgeProofResponse>,
      NormalizeWireType<DocumentPurgeProofResponse>
    >
  >();
});
