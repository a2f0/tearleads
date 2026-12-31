import { test } from "bun:test";
import type {
  ListContainerDocumentLanesRequest,
  ListContainerParentLanesRequest,
} from "../../request";
import type {
  ContainerKekLogResponse,
  ListContainerDocumentLanesResponse,
  ListContainerParentLanesResponse,
} from "../../response";
import {
  assertTypes,
  type PathOperationMatches,
  type RequestWireEqual,
  type ResponseWireAssignable,
} from "./openApiTypeAssertions.testUtils";

test("generated OpenAPI types match container read contracts", () => {
  assertTypes<
    [
      PathOperationMatches<
        "/containers/{containerId}/kek-log",
        "get",
        "containers.kekLog.get"
      >,
      ResponseWireAssignable<"containers.kekLog.get", ContainerKekLogResponse>,
      PathOperationMatches<
        "/containers/documents/query",
        "post",
        "containers.documentLanes.query"
      >,
      RequestWireEqual<
        "containers.documentLanes.query",
        ListContainerDocumentLanesRequest
      >,
      ResponseWireAssignable<
        "containers.documentLanes.query",
        ListContainerDocumentLanesResponse
      >,
      PathOperationMatches<
        "/containers/parent-lanes/query",
        "post",
        "containers.parentLanes.query"
      >,
      RequestWireEqual<
        "containers.parentLanes.query",
        ListContainerParentLanesRequest
      >,
      ResponseWireAssignable<
        "containers.parentLanes.query",
        ListContainerParentLanesResponse
      >,
    ]
  >();
});
