import { test } from "bun:test";
import type {
  ListContainerDocumentLanesRequest,
  ListContainerParentLanesRequest,
} from "../request";
import type {
  ContainerKekLogResponse,
  ListContainerDocumentLanesResponse,
  ListContainerParentLanesResponse,
} from "../response";
import type { operations, paths } from "./generatedOpenApi";
import {
  assertType,
  type IsAssignable,
  type IsEqual,
  type NormalizeWireType,
} from "./openApiTypeAssertions.testUtils";

type KekLogOperation = operations["containers.kekLog.get"];
type KekLogResponse =
  KekLogOperation["responses"][200]["content"]["application/json"];
type DocumentsOperation = operations["containers.documentLanes.query"];
type DocumentsRequest =
  DocumentsOperation["requestBody"]["content"]["application/json"];
type DocumentsResponse =
  DocumentsOperation["responses"][200]["content"]["application/json"];
type ParentLanesOperation = operations["containers.parentLanes.query"];
type ParentLanesRequest =
  ParentLanesOperation["requestBody"]["content"]["application/json"];
type ParentLanesResponse =
  ParentLanesOperation["responses"][200]["content"]["application/json"];

test("generated OpenAPI types match container read contracts", () => {
  assertType<
    IsEqual<paths["/containers/{containerId}/kek-log"]["get"], KekLogOperation>
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<KekLogResponse>,
      NormalizeWireType<ContainerKekLogResponse>
    >
  >();
  assertType<
    IsEqual<paths["/containers/documents/query"]["post"], DocumentsOperation>
  >();
  assertType<
    IsEqual<
      NormalizeWireType<DocumentsRequest>,
      NormalizeWireType<ListContainerDocumentLanesRequest>
    >
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<DocumentsResponse>,
      NormalizeWireType<ListContainerDocumentLanesResponse>
    >
  >();
  assertType<
    IsEqual<
      paths["/containers/parent-lanes/query"]["post"],
      ParentLanesOperation
    >
  >();
  assertType<
    IsEqual<
      NormalizeWireType<ParentLanesRequest>,
      NormalizeWireType<ListContainerParentLanesRequest>
    >
  >();
  assertType<
    IsAssignable<
      NormalizeWireType<ParentLanesResponse>,
      NormalizeWireType<ListContainerParentLanesResponse>
    >
  >();
});
