import {
  type JsonOperation,
  queryContainerWriterProjectionsOperation,
  queryDocumentWriterProjectionsOperation,
} from "@tearleads/validators/operation";
import {
  type ContainerWriterProjectionResponse,
  type DecodedContainerWriterProjectionBatchItem,
  type DecodedDocumentWriterProjectionBatchItem,
  type DocumentWriterProjectionResponse,
  decodeContainerWriterProjectionBatch,
  decodeDocumentWriterProjectionBatch,
} from "@tearleads/validators/response";
import type { ApiRequestRuntime } from "./apiRequestRuntime";
import { principalHistoryRequest } from "./principalHistoryRequest";
import { PrincipalHistoryRequestContext } from "./principalHistoryRequestContext";
import { withResourceRequestActivity } from "./resourceRequestActivity";
import {
  containerWriterProjectionsBatch,
  documentWriterProjectionsBatch,
} from "./routes/writerProjections";
import type { RequestResult, RequestResultOptions } from "./types";

function batchRead<T>(
  runtime: ApiRequestRuntime,
  spec: {
    readonly body: string;
    readonly decode: (value: unknown) => unknown;
    readonly operation: JsonOperation;
    readonly path: string;
    readonly validator: (value: unknown) => value is T;
  },
  options: RequestResultOptions,
): Promise<RequestResult<T>> {
  return principalHistoryRequest(runtime, {
    ...spec,
    context: new PrincipalHistoryRequestContext(
      runtime,
      "POST",
      spec.path,
      options,
      spec.operation,
      undefined,
      true,
    ),
    method: "POST",
  });
}

export interface ContainerBatchTarget {
  readonly id: string;
}

export function containerProjectionBatchRead(
  runtime: ApiRequestRuntime,
  input: {
    readonly includeMetadataDocument?: boolean | undefined;
    readonly targets: readonly ContainerBatchTarget[];
  },
  options: RequestResultOptions = {},
): Promise<
  RequestResult<readonly DecodedContainerWriterProjectionBatchItem[]>
> {
  const containerIds = input.targets.map((target) => target.id);
  return batchRead(
    runtime,
    {
      body: JSON.stringify({
        containerIds,
        ...(input.includeMetadataDocument
          ? { includeMetadataDocument: true }
          : {}),
      }),
      decode: (value) => decodeContainerWriterProjectionBatch(value),
      operation: queryContainerWriterProjectionsOperation,
      path: containerWriterProjectionsBatch.path,
      validator: containerWriterProjectionsBatch.isResponseFor(containerIds),
    },
    options,
  );
}

export function documentProjectionBatchRead(
  runtime: ApiRequestRuntime,
  documentIds: readonly string[],
  options: RequestResultOptions = {},
): Promise<RequestResult<readonly DecodedDocumentWriterProjectionBatchItem[]>> {
  return withResourceRequestActivity(documentIds, options, (trackedOptions) =>
    batchRead(
      runtime,
      {
        body: JSON.stringify({ documentIds }),
        decode: (value) => decodeDocumentWriterProjectionBatch(value),
        operation: queryDocumentWriterProjectionsOperation,
        path: documentWriterProjectionsBatch.path,
        validator: documentWriterProjectionsBatch.isResponseFor(documentIds),
      },
      trackedOptions,
    ),
  );
}

type SingleBatchItem<T> =
  | { readonly projection: T }
  | {
      readonly failure: {
        readonly code?: string | undefined;
        readonly error: string;
        readonly status: number;
      };
    };

function unwrapSingleBatchItem<T>(
  runtime: ApiRequestRuntime,
  operation: Pick<JsonOperation, "method" | "path">,
  path: string,
  id: string,
  result: RequestResult<readonly SingleBatchItem<T>[]>,
  options: RequestResultOptions,
): RequestResult<T> {
  if (!result.ok) return result;
  const [item] = result.data;
  if (!item) {
    return runtime.responseRequest.reportFailure({
      kind: "shape",
      message: `POST ${path}: Missing projection result for ${id}`,
      method: "POST",
      operation,
      options,
      path,
      status: 200,
      statusText: "OK",
    });
  }
  if ("projection" in item) return { data: item.projection, ok: true };
  return runtime.responseRequest.reportFailure({
    ...(item.failure.code === undefined ? {} : { code: item.failure.code }),
    kind: "http",
    message: `POST ${path}: ${item.failure.status} (${item.failure.error})`,
    method: "POST",
    operation,
    options,
    path,
    status: item.failure.status,
    statusText: "",
  });
}

export async function singleContainerProjectionRead(
  runtime: ApiRequestRuntime,
  target: ContainerBatchTarget,
  options: RequestResultOptions = {},
): Promise<RequestResult<ContainerWriterProjectionResponse>> {
  const result = await containerProjectionBatchRead(
    runtime,
    { targets: [target] },
    options,
  );
  return unwrapSingleBatchItem(
    runtime,
    queryContainerWriterProjectionsOperation,
    containerWriterProjectionsBatch.path,
    target.id,
    result,
    options,
  );
}

export async function singleDocumentProjectionRead(
  runtime: ApiRequestRuntime,
  documentId: string,
  options: RequestResultOptions = {},
): Promise<RequestResult<DocumentWriterProjectionResponse>> {
  const result = await documentProjectionBatchRead(
    runtime,
    [documentId],
    options,
  );
  return unwrapSingleBatchItem(
    runtime,
    queryDocumentWriterProjectionsOperation,
    documentWriterProjectionsBatch.path,
    documentId,
    result,
    options,
  );
}
