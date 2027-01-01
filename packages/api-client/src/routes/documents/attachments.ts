import {
  type ListRecoverableDocumentAttachmentsQuery,
  listRecoverableDocumentAttachmentsOperation,
  operationRequestPath,
} from "@tearleads/validators/operation";

export function recoverableAttachmentsPath(
  documentId: string,
  query: ListRecoverableDocumentAttachmentsQuery,
) {
  const base = operationRequestPath(
    listRecoverableDocumentAttachmentsOperation,
    { documentId },
  );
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
}
