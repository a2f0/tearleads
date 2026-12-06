import {
  isListDocumentAttachmentsOperationResponse,
  isListRecoverableDocumentAttachmentsOperationResponse,
  type ListRecoverableDocumentAttachmentsQuery,
  listDocumentAttachmentsOperation,
  listRecoverableDocumentAttachmentsOperation,
  operationRequestPath,
} from "@tearleads/validators/operation";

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
  isResponse: isListRecoverableDocumentAttachmentsOperationResponse,
  method: listRecoverableDocumentAttachmentsOperation.method,
  path(
    documentId: string,
    query?: ListRecoverableDocumentAttachmentsQuery | undefined,
  ) {
    const base = operationRequestPath(
      listRecoverableDocumentAttachmentsOperation,
      { documentId },
    );
    if (!query) return base;
    const params = new URLSearchParams();
    if (query.slotId !== undefined) params.set("slotId", query.slotId);
    if (query.afterBindingId !== undefined) {
      params.set("afterBindingId", query.afterBindingId);
    }
    if (query.beforeDetachedAt !== undefined) {
      params.set("beforeDetachedAt", query.beforeDetachedAt);
    }
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const encoded = params.toString();
    return encoded.length > 0 ? `${base}?${encoded}` : base;
  },
};
