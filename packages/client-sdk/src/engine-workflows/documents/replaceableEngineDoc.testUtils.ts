import type {
  EngineCheckedDocumentFile,
  EngineDocumentFileRef,
  EngineDocumentSessionSnapshot,
} from "@tearleads/core/engine-wasm";
import { sha256Hex } from "@tearleads/crypto";
import { DEFAULT_DOCUMENT_KIND } from "../../data/documents/documentConstants";
import type { EngineClientCommand } from "../../engine";
import { localAttachmentStorageKey } from "./engineDocumentStoreHelpers";

export type StoredDocument = Pick<
  EngineDocumentSessionSnapshot,
  | "attachments"
  | "canWrite"
  | "documentId"
  | "documentKind"
  | "icon"
  | "rows"
  | "structuredFields"
  | "text"
>;

export type EditCommand = Extract<
  EngineClientCommand,
  { readonly method: "applyDocumentSessionEdit" }
>;
export type SaveCommand = Extract<
  EngineClientCommand,
  { readonly method: "saveDocument" }
>;
export type RestoreCommand = Extract<
  EngineClientCommand,
  { readonly method: "restoreDocumentContent" }
>;
export type RelinkCommand = Extract<
  EngineClientCommand,
  { readonly method: "relinkDocument" }
>;
export type Edit = Extract<
  EditCommand["params"],
  { readonly edit: unknown }
>["edit"];

export const EMPTY_STORED_DOCUMENT: StoredDocument = {
  attachments: [],
  canWrite: true,
  documentId: null,
  documentKind: "note",
  icon: null,
  rows: [],
  structuredFields: {},
  text: "",
};

/** What a row holds beside its cells, if nothing is known of who wrote it. */
export const UNKNOWN_WRITER = {
  createdAt: null,
  createdBy: null,
  createdByPeer: null,
  fieldEditors: {},
  updatedAt: null,
  updatedBy: null,
  updatedByPeer: null,
};

export function applyFakeEdit(
  document: StoredDocument,
  edit: Edit,
): StoredDocument {
  switch (edit.kind) {
    case "setText":
      return { ...document, text: edit.text };
    case "patchFields": {
      const structuredFields = { ...document.structuredFields };
      for (const [key, value] of Object.entries(edit.patch)) {
        if (value === null) delete structuredFields[key];
        else structuredFields[key] = value;
      }
      return { ...document, structuredFields };
    }
    case "upsertRow": {
      const others = document.rows.filter((row) => row.id !== edit.rowId);
      const held = document.rows.find((row) => row.id === edit.rowId);
      const fields = { ...held?.fields, ...edit.fields };
      const row = { ...UNKNOWN_WRITER, fields, id: edit.rowId };
      return { ...document, rows: [...others, row] };
    }
    case "replaceAttachment": {
      const { data, mimeType, name, slotId } = edit.attachment;
      const others = document.attachments.filter(
        (att) => att.slotId !== slotId,
      );
      const next = {
        byteLength: data.byteLength,
        contentSha256: sha256Hex(data),
        mimeType: mimeType ?? null,
        name,
        slotId,
      };
      return { ...document, attachments: [...others, next] };
    }
    default:
      throw new Error(`The fake engine knows no ${edit.kind}.`);
  }
}

export function applyFakeRestore(
  held: StoredDocument,
  content: NonNullable<RestoreCommand["params"]["content"]>,
  blobs: ReadonlyMap<string, Uint8Array>,
  nextRowId: () => string,
): Partial<StoredDocument> {
  const survivingIds = new Set(held.rows.map((row) => row.id));
  const rows = (content.rows ?? []).map((row) => ({
    ...UNKNOWN_WRITER,
    fields: { ...row.fields },
    id: survivingIds.has(row.id) ? row.id : nextRowId(),
  }));
  const attachments = restoreFakeAttachments(
    held.attachments,
    content.attachments,
    blobs,
  );
  const structuredFields =
    held.documentKind === DEFAULT_DOCUMENT_KIND
      ? held.structuredFields
      : { ...content.structuredFields };
  return {
    attachments,
    rows,
    structuredFields,
    text: content.text,
  };
}

function restoreFakeAttachments(
  live: StoredDocument["attachments"],
  targets: NonNullable<RestoreCommand["params"]["content"]>["attachments"],
  blobs: ReadonlyMap<string, Uint8Array>,
): StoredDocument["attachments"] {
  if (!targets) return live;
  const next = [...live];
  for (const target of targets) {
    const index = next.findIndex((entry) => entry.slotId === target.slotId);
    if (index === -1) {
      next.push({
        ...target,
        mimeType: target.mimeType ?? null,
        storageKey: null,
      });
      continue;
    }
    const current = next[index];
    if (!current || current.contentSha256 === target.contentSha256) continue;
    const key = localAttachmentStorageKey(target.contentSha256);
    const bytes = blobs.get(key);
    if (bytes && sha256Hex(bytes) === target.contentSha256) {
      next[index] = {
        ...target,
        byteLength: bytes.byteLength,
        mimeType: target.mimeType ?? null,
        storageKey: key,
      };
    }
  }
  return next;
}

/** Which files are here. The fake engine keeps no record of a lost one. */
export function checkFakeFiles(
  blobs: ReadonlyMap<string, Uint8Array>,
  files: ReadonlyArray<EngineDocumentFileRef>,
): ReadonlyArray<EngineCheckedDocumentFile> {
  return files.map(({ contentSha256, slotId }) => {
    const storageKey = localAttachmentStorageKey(contentSha256);
    return blobs.has(storageKey)
      ? { slotId, state: "held", storageKey }
      : { slotId, state: "not-yet-here" };
  });
}
