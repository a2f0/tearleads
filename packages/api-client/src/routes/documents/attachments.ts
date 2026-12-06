import {
  isListDocumentAttachmentsOperationResponse,
  listDocumentAttachmentsOperation,
  listRecoverableDocumentAttachmentsOperation,
  operationRequestPath,
} from "@tearleads/validators/operation";
import type { ListRecoverableDocumentAttachmentsResponse } from "@tearleads/validators/response";

export const listDocumentAttachments = {
  isResponse: isListDocumentAttachmentsOperationResponse,
  method: listDocumentAttachmentsOperation.method,
  path(documentId: string) {
    return operationRequestPath(listDocumentAttachmentsOperation, {
      documentId,
    });
  },
};

export const listRecoverableDocumentAttachments = {
  isResponse(
    value: unknown,
  ): value is ListRecoverableDocumentAttachmentsResponse {
    return listRecoverableDocumentAttachmentsOperation.responses[200].safeParse(
      value,
    ).success;
  },
  method: listRecoverableDocumentAttachmentsOperation.method,
  path(documentId: string) {
    return operationRequestPath(listRecoverableDocumentAttachmentsOperation, {
      documentId,
    });
  },
};
