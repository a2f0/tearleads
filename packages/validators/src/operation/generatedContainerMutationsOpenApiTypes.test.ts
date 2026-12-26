import { test } from "bun:test";
import type { ContainerCreateWithMetadataDocumentRequest } from "../request";
import type {
  ContainerCreateWithMetadataDocumentResponse,
  ContainerDeleteResponse,
} from "../response";
import type { operations, paths } from "./generatedOpenApi";
import {
  assertType,
  type IsAssignable,
  type IsEqual,
  type NormalizeWireType,
} from "./openApiTypeAssertions.testUtils";

type MetadataOperation = operations["containers.withMetadataDocument.create"];
type MetadataRequest =
  MetadataOperation["requestBody"]["content"]["application/json"];
type MetadataResponse =
  MetadataOperation["responses"][200]["content"]["application/json"];
type DeleteOperation = operations["containers.delete"];
type DeleteResponse =
  DeleteOperation["responses"][200]["content"]["application/json"];

test("generated OpenAPI types match container mutation contracts", () => {
  assertType<
    IsEqual<
      paths["/containers/with-metadata-document"]["post"],
      MetadataOperation
    >
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<MetadataRequest>,
      NormalizeWireType<ContainerCreateWithMetadataDocumentRequest>
    >
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<MetadataResponse>,
      NormalizeWireType<ContainerCreateWithMetadataDocumentResponse>
    >
  >();

  assertType<
    IsEqual<paths["/containers/{containerId}/delete"]["post"], DeleteOperation>
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<DeleteResponse>,
      NormalizeWireType<ContainerDeleteResponse>
    >
  >();

  assertType<
    IsEqual<
      paths["/containers/{containerId}/move"]["post"],
      operations["containers.move"]
    >
  >();
  assertType<
    IsEqual<
      paths["/containers/{containerId}/rekey"]["post"],
      operations["containers.rekey"]
    >
  >();
  assertType<
    IsEqual<
      paths["/containers/{containerId}/revoke"]["post"],
      operations["containers.revoke"]
    >
  >();
  assertType<
    IsEqual<
      paths["/containers/{containerId}/share"]["post"],
      operations["containers.share"]
    >
  >();
});
