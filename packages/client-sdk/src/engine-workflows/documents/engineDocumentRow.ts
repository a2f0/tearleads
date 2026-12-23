import type { EngineDocumentSessionRow } from "@tearleads/core/engine-wasm";
import type { DocumentRow } from "../../data/documents/documentRowTypes";

/** A row of the engine as the document store, the history and the app hold it. */
export function mapEngineDocumentRow(
  row: EngineDocumentSessionRow,
): DocumentRow {
  return {
    createdAt: row.createdAt ?? "",
    createdBy: row.createdBy ?? "",
    createdByPeer: row.createdByPeer,
    fieldEditors: { ...row.fieldEditors },
    fields: { ...row.fields },
    id: row.id,
    updatedAt: row.updatedAt ?? "",
    updatedBy: row.updatedBy ?? "",
    updatedByPeer: row.updatedByPeer,
  };
}
