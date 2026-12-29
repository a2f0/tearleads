import {
  DEFAULT_DOCUMENT_KIND,
  type DocumentSnapshot,
  type EngineSliceParamsMap,
  type EngineSliceView,
} from "@tearleads/client-sdk";
import { mapEngineDocumentRow } from "@tearleads/client-sdk/engine-workflows";
import { useMemo } from "react";
import { useOptionalEngineSlice } from "../../providers/engine/useEngineSlice";

/**
 * Subscribes to the live SQLite-backed Rust `"document-session"` ViewModel
 * slice for `localId` when `EngineProvider` has an open `EngineClient`, or
 * returns `null` in legacy mode.
 */
export function useDocumentSessionEngineSlice(
  localId?: string | null,
  options?: { readonly enabled?: boolean | undefined },
): EngineSliceView<"document-session"> | null {
  const params = useMemo<EngineSliceParamsMap["document-session"] | undefined>(
    () => (localId ? { localId } : undefined),
    [localId],
  );
  const enabled = (options?.enabled ?? true) && Boolean(localId);
  return useOptionalEngineSlice("document-session", params, { enabled });
}

function deriveNoteTitleFromText(text: string, fallback: string): string {
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return fallback.length > 0 ? fallback : "Untitled note";
}

function extractStringFields(
  fields: Readonly<Record<string, unknown>>,
): Readonly<Record<string, string>> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "string") {
      result[key] = value;
    }
  }
  return result;
}

/** The stored fields with what was typed here in their place. */
function withUnsavedFields(
  fields: Readonly<Record<string, unknown>>,
  unsaved: Readonly<Record<string, string | null>> = {},
): Readonly<Record<string, string>> {
  return extractStringFields({ ...fields, ...unsaved });
}

/**
 * Projects a live Rust `"document-session"` slice snapshot onto the document
 * store snapshot while preserving legacy fallback whenever the slice is absent
 * or has no loaded document yet.
 */
export function applyDocumentSessionEngineSlice(
  snapshot: DocumentSnapshot,
  engineSlice: EngineSliceView<"document-session"> | null,
): DocumentSnapshot {
  if (engineSlice?.status !== "ready" || engineSlice.state.document === null) {
    return snapshot;
  }

  const doc = engineSlice.state.document;
  const documentKind =
    doc.documentKind.trim().length > 0
      ? doc.documentKind
      : snapshot.documentKind;
  // What was typed before the document opened, and could not be stored, is only
  // in the store's snapshot.
  const { unsavedInput } = snapshot;
  const text = unsavedInput?.text ?? doc.text;
  const structuredFields = withUnsavedFields(
    doc.fields,
    unsavedInput?.structuredFields,
  );
  const title =
    documentKind === DEFAULT_DOCUMENT_KIND
      ? deriveNoteTitleFromText(text, snapshot.title)
      : snapshot.title;

  return {
    ...snapshot,
    attachments: doc.attachments.map((attachment) => ({
      byteLength: attachment.byteLength,
      contentSha256: attachment.contentSha256,
      mimeType: attachment.mimeType,
      name: attachment.name,
      slotId: attachment.slotId,
    })),
    documentKind,
    ready: true,
    rows: doc.rows.map(mapEngineDocumentRow),
    structuredFields,
    text,
    title,
    versionVector: doc.versionVector,
  };
}
