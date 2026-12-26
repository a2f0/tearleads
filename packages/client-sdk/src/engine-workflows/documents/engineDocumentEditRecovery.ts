import type {
  EngineDocumentSessionEdit,
  EngineDocumentSessionSnapshot,
} from "@tearleads/core/engine-wasm";
import { toFingerprint } from "@tearleads/crypto";
import { isEngineLostError } from "../../sqlite/engine-worker/engineLostError";
import { hasEngineCode } from "../engineErrorCode";

/** How often one edit may lose its engine before it counts as refused. */
export const MAX_EDIT_ATTEMPTS = 3;

/** The engine is there and has no open session for the document. */
function isSessionNotOpenError(error: unknown): boolean {
  return hasEngineCode(error, "session_not_open");
}

/** The document is no longer on this device. */
export function isDocumentGoneError(error: unknown): boolean {
  return (
    hasEngineCode(error, "not_found") || hasEngineCode(error, "remotely_purged")
  );
}

/** The engine answered, and did not take the edit. */
export function isCertainlyNotTaken(error: unknown): boolean {
  return isDocumentGoneError(error) || isSessionNotOpenError(error);
}

/** The document has to be opened again before the edit can be sent. */
export function isSessionLostError(error: unknown): boolean {
  return isEngineLostError(error) || isSessionNotOpenError(error);
}

type EditOf<Kind extends EngineDocumentSessionEdit["kind"]> = Extract<
  EngineDocumentSessionEdit,
  { readonly kind: Kind }
>;

function remainingRow(
  edit: EditOf<"upsertRow">,
  session: EngineDocumentSessionSnapshot,
): EngineDocumentSessionEdit | null {
  const row = session.rows.find((candidate) => candidate.id === edit.rowId);
  // A row that was there and is gone was deleted, and stays deleted.
  if (!row) return edit.replaceAllFields ? edit : null;
  return Object.entries(edit.fields).every(
    ([key, value]) => row.fields[key] === value,
  )
    ? null
    : edit;
}

function remainingFields(
  edit: EditOf<"patchFields">,
  session: EngineDocumentSessionSnapshot,
): EngineDocumentSessionEdit | null {
  const patch = Object.fromEntries(
    Object.entries(edit.patch).filter(
      ([key, value]) => (session.structuredFields[key] ?? null) !== value,
    ),
  );
  return Object.keys(patch).length > 0 ? { ...edit, patch } : null;
}

function remainingAttachments(
  edit: EditOf<"addAttachments">,
  session: EngineDocumentSessionSnapshot,
): EngineDocumentSessionEdit | null {
  const held = new Set(session.attachments.map((held) => held.slotId));
  const attachments = edit.attachments.filter(
    ({ slotId }) => !held.has(slotId),
  );
  const settles =
    edit.settleDeferredInitialUpdate && session.deferInitialUpdate;
  return attachments.length > 0 || settles ? { ...edit, attachments } : null;
}

function fingerprintAttachment(
  data: Uint8Array,
  digests?: Map<Uint8Array, Promise<string>>,
): Promise<string> {
  const cached = digests?.get(data);
  if (cached) return cached;
  const computed = toFingerprint(data);
  digests?.set(data, computed);
  return computed;
}

async function remainingReplacement(
  edit: EditOf<"replaceAttachment">,
  session: EngineDocumentSessionSnapshot,
  digests?: Map<Uint8Array, Promise<string>>,
): Promise<EngineDocumentSessionEdit | null> {
  const { data, mimeType, name, slotId } = edit.attachment;
  const matchesMetadata = session.attachments.filter(
    (held) =>
      held.slotId === slotId &&
      held.mimeType === mimeType &&
      held.name === name,
  );
  let isReplaced = false;
  if (matchesMetadata.length > 0) {
    const contentSha256 = await fingerprintAttachment(data, digests);
    isReplaced = matchesMetadata.some(
      (held) => held.contentSha256 === contentSha256,
    );
  }
  const settles =
    edit.settleDeferredInitialUpdate && session.deferInitialUpdate;
  return isReplaced && !settles ? null : edit;
}

function remainingRemovals(
  edit: EditOf<"removeAttachments">,
  session: EngineDocumentSessionSnapshot,
): EngineDocumentSessionEdit | null {
  const slotIds = edit.slotIds.filter((slotId) =>
    session.attachments.some((held) => held.slotId === slotId),
  );
  return slotIds.length > 0 ? { ...edit, slotIds } : null;
}

async function remainingBatch(
  edit: EditOf<"batch">,
  session: EngineDocumentSessionSnapshot,
  digests?: Map<Uint8Array, Promise<string>>,
): Promise<EngineDocumentSessionEdit | null> {
  const edits: EngineDocumentSessionEdit[] = [];
  for (const one of edit.edits) {
    const remaining = await remainingDocumentEdit(one, session, digests);
    if (remaining) edits.push(remaining);
  }
  return edits.length > 0 ? { ...edit, edits } : null;
}

/**
 * What is left to do of an edit that may have been stored before its engine
 * stopped, judged by the document as another engine read it. Null: nothing.
 */
export async function remainingDocumentEdit(
  edit: EngineDocumentSessionEdit,
  session: EngineDocumentSessionSnapshot,
  digests?: Map<Uint8Array, Promise<string>>,
): Promise<EngineDocumentSessionEdit | null> {
  switch (edit.kind) {
    case "setText":
      return session.text === edit.text ? null : edit;
    case "setField":
      return (session.structuredFields[edit.key] ?? null) === edit.value
        ? null
        : edit;
    case "patchFields":
      return remainingFields(edit, session);
    case "setIcon":
      return session.icon === edit.icon ? null : edit;
    case "upsertRow":
      return remainingRow(edit, session);
    case "deleteRow":
      return session.rows.some((row) => row.id === edit.rowId) ? edit : null;
    case "addAttachments":
      return remainingAttachments(edit, session);
    case "replaceAttachment":
      return remainingReplacement(edit, session, digests);
    case "removeAttachments":
      return remainingRemovals(edit, session);
    case "batch":
      return remainingBatch(edit, session, digests);
    case "spliceText":
      // It says where, not what, so it cannot be compared with the text.
      return edit;
  }
}
