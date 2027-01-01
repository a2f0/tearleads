import {
  getDocumentPurgeProofOperation,
  operationRequestPath,
  operationRequestPathWithQuery,
  purgeDocumentOperation,
} from "@tearleads/validators/operation";
import type { DocumentPurgeRequest } from "@tearleads/validators/request";
import type { ApiRequestRuntime } from "./apiRequestRuntime";
import { okResponseGuard } from "./operationResponse";
import { principalHistoryRequest } from "./principalHistoryRequest";
import { dataOrNull, type RequestResultOptions } from "./types";

export interface DocumentPurgeProofOptions {
  readonly documentCheckpointManifestHash?: string;
}

export async function purgeDocument(
  runtime: ApiRequestRuntime,
  documentId: string,
  input: DocumentPurgeRequest,
  options: RequestResultOptions,
) {
  const operation = purgeDocumentOperation;
  const result = await principalHistoryRequest(runtime, {
    path: operationRequestPath(operation, { documentId }),
    validator: okResponseGuard(operation),
    method: operation.method,
    body: JSON.stringify(input),
    options,
    operation,
  });
  return dataOrNull(result);
}

export async function getDocumentPurgeProof(
  runtime: ApiRequestRuntime,
  documentId: string,
  options: DocumentPurgeProofOptions | undefined,
  requestOptions: RequestResultOptions,
) {
  const operation = getDocumentPurgeProofOperation;
  const result = await principalHistoryRequest(runtime, {
    path: operationRequestPathWithQuery(
      operation,
      { documentId },
      {
        documentCheckpointManifestHash: options?.documentCheckpointManifestHash,
      },
    ),
    validator: okResponseGuard(operation),
    method: operation.method,
    options: requestOptions,
    operation,
  });
  return dataOrNull(result);
}
