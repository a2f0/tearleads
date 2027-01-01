import {
  createContainerWithMetadataDocumentOperation,
  isContainerMutationOperationRequest,
  isContainerRotationOperationRequest,
  isContainerRotationOperationResponse,
  isCreateContainerWithMetadataDocumentOperationRequest,
  isCreateContainerWithMetadataDocumentOperationResponse,
  isShareContainerOperationResponse,
  moveContainerOperation,
  operationRequestPath,
  operationRequestPathWithQuery,
  reciteContainerOperation,
  rekeyContainerOperation,
  revokeContainerOperation,
  shareContainerOperation,
} from "@tearleads/validators/operation";
import { isContainerReciteRequest } from "@tearleads/validators/request";
import { isContainerReciteResponse } from "@tearleads/validators/response";

function createContainerRotationRoute(
  operation:
    | typeof moveContainerOperation
    | typeof rekeyContainerOperation
    | typeof revokeContainerOperation,
) {
  return {
    isRequest: isContainerRotationOperationRequest,
    isResponse: isContainerRotationOperationResponse,
    method: operation.method,
    path: (containerId: string) =>
      operationRequestPath(operation, { containerId }),
  } as const;
}

export const containerRecite = {
  isRequest: isContainerReciteRequest,
  isResponse: isContainerReciteResponse,
  method: reciteContainerOperation.method,
  path: (containerId: string) =>
    operationRequestPath(reciteContainerOperation, { containerId }),
} as const;

export const containerCreateWithMetadataDocument = {
  isRequest: isCreateContainerWithMetadataDocumentOperationRequest,
  isResponse: isCreateContainerWithMetadataDocumentOperationResponse,
  method: createContainerWithMetadataDocumentOperation.method,
  path: operationRequestPath(createContainerWithMetadataDocumentOperation, {}),
} as const;

export const containerShare = {
  isRequest: isContainerMutationOperationRequest,
  isResponse: isShareContainerOperationResponse,
  method: shareContainerOperation.method,
  path: (containerId: string, readModelCursor?: string) =>
    operationRequestPathWithQuery(
      shareContainerOperation,
      { containerId },
      { readModelCursor },
    ),
} as const;

export const containerRevoke = createContainerRotationRoute(
  revokeContainerOperation,
);

export const containerRekey = createContainerRotationRoute(
  rekeyContainerOperation,
);

export const containerMove = createContainerRotationRoute(
  moveContainerOperation,
);
