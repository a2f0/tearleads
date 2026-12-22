import { expect } from "bun:test";
import type {
  QueryContainerWriterProjectionsRequest,
  QueryDocumentWriterProjectionsRequest,
} from "@tearleads/validators/request";
import {
  type ContainerWriterProjectionResponse,
  type DecodedContainerWriterProjectionBatchItem,
  type DecodedDocumentWriterProjectionBatchItem,
  type DocumentWriterProjectionResponse,
  decodeContainerWriterProjectionBatch,
  decodeDocumentWriterProjectionBatch,
  isContainerWriterProjectionResponse,
  isDocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import { routeApp } from "../../src/routeApp";

export async function queryContainerWriterProjectionRequest(
  containerId: string,
  token: string,
  extra?: Omit<QueryContainerWriterProjectionsRequest, "containerIds">,
): Promise<Response> {
  return routeApp.request("/containers/writer-projections/query", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      containerIds: [containerId],
      ...extra,
    }),
  });
}

export async function queryDocumentWriterProjectionRequest(
  documentId: string,
  token: string,
  extra?: Omit<QueryDocumentWriterProjectionsRequest, "documentIds">,
): Promise<Response> {
  return routeApp.request("/documents/writer-projections/query", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      documentIds: [documentId],
      ...extra,
    }),
  });
}

/** Decodes a single-item batch container writer projection response (success or failure). */
export function decodeServedContainerProjectionItem(
  value: unknown,
): DecodedContainerWriterProjectionBatchItem {
  const items = decodeContainerWriterProjectionBatch(value);
  if (items?.length !== 1 || !items[0]) {
    throw new Error("Expected a single-item container writer projection batch");
  }
  return items[0];
}

/** Decodes a single-item batch document writer projection response (success or failure). */
export function decodeServedDocumentProjectionItem(
  value: unknown,
): DecodedDocumentWriterProjectionBatchItem {
  const items = decodeDocumentWriterProjectionBatch(value);
  if (items?.length !== 1 || !items[0]) {
    throw new Error("Expected a single-item document writer projection batch");
  }
  return items[0];
}

/** Resolves a served projection's manifest-hash citations, as clients do. */
export function decodeServedContainerProjection(
  value: unknown,
): ContainerWriterProjectionResponse {
  const item = decodeServedContainerProjectionItem(value);
  if ("failure" in item) {
    throw new Error(
      `Expected a served container writer projection, got ${item.failure.status}: ${item.failure.error}`,
    );
  }
  return item.projection;
}

/** Resolves a served projection's manifest-hash citations, as clients do. */
export function decodeServedDocumentProjection(
  value: unknown,
): DocumentWriterProjectionResponse {
  const item = decodeServedDocumentProjectionItem(value);
  if ("failure" in item) {
    throw new Error(
      `Expected a served document writer projection, got ${item.failure.status}: ${item.failure.error}`,
    );
  }
  return item.projection;
}

/** Expects a 200 projection batch and decodes its single item. */
async function decodeServedBatch<T>(
  response: Response,
  decode: (value: unknown) => T,
): Promise<T> {
  expect(response.status).toBe(200);
  return decode(await response.json());
}

/** Queries one container's projection batch item (success or failure). */
export async function queryContainerProjectionItem(
  containerId: string,
  token: string,
  extra?: Parameters<typeof queryContainerWriterProjectionRequest>[2],
): Promise<DecodedContainerWriterProjectionBatchItem> {
  return decodeServedBatch(
    await queryContainerWriterProjectionRequest(containerId, token, extra),
    decodeServedContainerProjectionItem,
  );
}

/** Queries one document's projection batch item (success or failure). */
export async function queryDocumentProjectionItem(
  documentId: string,
  token: string,
): Promise<DecodedDocumentWriterProjectionBatchItem> {
  return decodeServedBatch(
    await queryDocumentWriterProjectionRequest(documentId, token),
    decodeServedDocumentProjectionItem,
  );
}

/** Queries one container's projection and expects it served. */
export async function expectServedContainerProjection(
  containerId: string,
  token: string,
): Promise<ContainerWriterProjectionResponse> {
  const projection = await decodeServedBatch(
    await queryContainerWriterProjectionRequest(containerId, token),
    decodeServedContainerProjection,
  );
  expect(isContainerWriterProjectionResponse(projection)).toBe(true);
  return projection;
}

/** Queries one document's projection and expects it served. */
export async function expectServedDocumentProjection(
  documentId: string,
  token: string,
): Promise<DocumentWriterProjectionResponse> {
  const projection = await decodeServedBatch(
    await queryDocumentWriterProjectionRequest(documentId, token),
    decodeServedDocumentProjection,
  );
  expect(isDocumentWriterProjectionResponse(projection)).toBe(true);
  return projection;
}
