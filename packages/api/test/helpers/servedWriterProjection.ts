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

async function queryWriterProjectionRequest(
  path: string,
  token: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return routeApp.request(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function decodeSingleBatchItem<T>(
  value: unknown,
  decode: (raw: unknown) => readonly T[] | null,
  label: string,
): T {
  const items = decode(value);
  if (items?.length !== 1 || !items[0]) {
    throw new Error(`Expected a single-item ${label} writer projection batch`);
  }
  return items[0];
}

function unwrapServedProjection<T>(
  item:
    | { readonly failure: { readonly error: string; readonly status: number } }
    | { readonly projection: T },
  label: string,
): T {
  if ("failure" in item) {
    throw new Error(
      `Expected a served ${label} writer projection, got ${item.failure.status}: ${item.failure.error}`,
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

async function expectServedProjection<T>(
  responsePromise: Promise<Response>,
  decode: (value: unknown) => T,
  guard: (value: unknown) => boolean,
): Promise<T> {
  const projection = await decodeServedBatch(await responsePromise, decode);
  expect(guard(projection)).toBe(true);
  return projection;
}

export async function queryContainerWriterProjectionRequest(
  containerId: string,
  token: string,
  extra?: Partial<QueryContainerWriterProjectionsRequest>,
): Promise<Response> {
  return queryWriterProjectionRequest(
    "/containers/writer-projections/query",
    token,
    { containerIds: [containerId], ...extra },
  );
}

export async function queryDocumentWriterProjectionRequest(
  documentId: string,
  token: string,
  extra?: Omit<QueryDocumentWriterProjectionsRequest, "documentIds">,
): Promise<Response> {
  return queryWriterProjectionRequest(
    "/documents/writer-projections/query",
    token,
    { documentIds: [documentId], ...extra },
  );
}

/** Decodes a single-item batch container writer projection response (success or failure). */
export function decodeServedContainerProjectionItem(
  value: unknown,
): DecodedContainerWriterProjectionBatchItem {
  return decodeSingleBatchItem(
    value,
    decodeContainerWriterProjectionBatch,
    "container",
  );
}

/** Decodes a single-item batch document writer projection response (success or failure). */
export function decodeServedDocumentProjectionItem(
  value: unknown,
): DecodedDocumentWriterProjectionBatchItem {
  return decodeSingleBatchItem(
    value,
    decodeDocumentWriterProjectionBatch,
    "document",
  );
}

/** Resolves a served projection's manifest-hash citations, as clients do. */
export function decodeServedContainerProjection(
  value: unknown,
): ContainerWriterProjectionResponse {
  return unwrapServedProjection(
    decodeServedContainerProjectionItem(value),
    "container",
  );
}

/** Resolves a served projection's manifest-hash citations, as clients do. */
export function decodeServedDocumentProjection(
  value: unknown,
): DocumentWriterProjectionResponse {
  return unwrapServedProjection(
    decodeServedDocumentProjectionItem(value),
    "document",
  );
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
export function expectServedContainerProjection(
  containerId: string,
  token: string,
): Promise<ContainerWriterProjectionResponse> {
  return expectServedProjection(
    queryContainerWriterProjectionRequest(containerId, token),
    decodeServedContainerProjection,
    isContainerWriterProjectionResponse,
  );
}

/** Queries one document's projection and expects it served. */
export function expectServedDocumentProjection(
  documentId: string,
  token: string,
): Promise<DocumentWriterProjectionResponse> {
  return expectServedProjection(
    queryDocumentWriterProjectionRequest(documentId, token),
    decodeServedDocumentProjection,
    isDocumentWriterProjectionResponse,
  );
}
