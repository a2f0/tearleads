import type { EngineDocumentSessionSnapshot } from "@tearleads/core/engine-wasm";
import { sha256Hex } from "@tearleads/crypto";
import { DEFAULT_DOCUMENT_KIND } from "../../data/documents/documentConstants";
import type { DocumentRestoreContent } from "../../data/documents/documentRestore";
import type { EngineClient } from "../../engine";
import {
  EngineLostError,
  isEngineLostError,
} from "../../sqlite/engine-worker/engineLostError";
import { runAcrossEngineLoss } from "./engineDocumentEngineLoss";
import {
  buildEngineRestorePayload,
  localAttachmentStorageKey,
} from "./engineDocumentStoreHelpers";
import type { EngineDocumentOpenOutcome } from "./engineDocumentStoreState";

function hasSameValues(
  held: Readonly<Record<string, string>>,
  wanted: Readonly<Record<string, string>>,
): boolean {
  const keys = Object.keys(wanted);
  return (
    keys.length === Object.keys(held).length &&
    keys.every((key) => held[key] === wanted[key])
  );
}

function extractStringFields(
  raw: Readonly<Record<string, unknown>>,
): Readonly<Record<string, string>> {
  const fields: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string") fields[key] = value;
  }
  return fields;
}

/**
 * Restore updates surviving rows by id, removes rows absent from `wanted`, and
 * re-adds deleted rows under fresh ids without restoring row order.
 */
function hasRestoredRows(
  held: EngineDocumentSessionSnapshot["rows"],
  wanted: DocumentRestoreContent["rows"],
  beforeRowIds?: ReadonlySet<string> | undefined,
): boolean {
  if (held.length !== wanted.length) return false;
  const heldById = new Map(held.map((row) => [row.id, row]));
  const matchedIds = new Set<string>();
  const unmatchedWanted: Array<DocumentRestoreContent["rows"][number]> = [];
  for (const target of wanted) {
    const surviving = heldById.get(target.id);
    if (surviving) {
      if (!hasSameValues(surviving.fields, target.fields)) return false;
      matchedIds.add(surviving.id);
    } else {
      unmatchedWanted.push(target);
    }
  }
  const unmatchedHeld = held.filter((row) => !matchedIds.has(row.id));
  if (unmatchedHeld.length !== unmatchedWanted.length) return false;
  if (beforeRowIds && unmatchedHeld.some((row) => beforeRowIds.has(row.id))) {
    return false;
  }
  const pool = [...unmatchedHeld];
  for (const target of unmatchedWanted) {
    const index = pool.findIndex((row) =>
      hasSameValues(row.fields, target.fields),
    );
    if (index === -1) return false;
    pool.splice(index, 1);
  }
  return true;
}

function hasRestoredAttachments(
  attachments: EngineDocumentSessionSnapshot["attachments"],
  wantedFiles: DocumentRestoreContent["attachments"],
  unrecoverable: ReadonlySet<string>,
): boolean {
  if (wantedFiles === undefined) return true;
  return wantedFiles.every((wanted) =>
    attachments.some(
      (held) =>
        held.slotId === wanted.slotId &&
        (held.contentSha256 === wanted.contentSha256 ||
          unrecoverable.has(wanted.slotId)),
    ),
  );
}

/**
 * Slots whose historical file was replaced and is not intact locally. Restore
 * keeps the newer file on those slots instead of pointing at a missing blob.
 */
async function findUnrecoverableReplacedSlots(
  client: EngineClient,
  session: EngineDocumentSessionSnapshot,
  content: DocumentRestoreContent,
): Promise<ReadonlySet<string>> {
  const unrecoverable = new Set<string>();
  const wantedFiles = content.attachments;
  if (!wantedFiles) return unrecoverable;
  for (const wanted of wantedFiles) {
    const held = session.attachments.find(
      (entry) => entry.slotId === wanted.slotId,
    );
    if (!held || held.contentSha256 === wanted.contentSha256) continue;
    try {
      const response = await client.dispatch({
        method: "readBlob",
        storageKey: localAttachmentStorageKey(wanted.contentSha256),
      });
      const intact =
        response.kind === "blobRead" &&
        response.bytes !== null &&
        sha256Hex(response.bytes) === wanted.contentSha256;
      if (!intact) unrecoverable.add(wanted.slotId);
    } catch (error) {
      if (isEngineLostError(error)) throw error;
      // An unreadable or damaged local blob cannot be restored by the engine.
      unrecoverable.add(wanted.slotId);
    }
  }
  return unrecoverable;
}

async function rawFieldsMatchRestored(
  client: EngineClient,
  localId: string,
  documentKind: string,
  wantedFields: DocumentRestoreContent["structuredFields"],
): Promise<boolean> {
  // Rust restore_document_content skips structured_fields on default notes.
  if (documentKind === DEFAULT_DOCUMENT_KIND) return true;
  // Session snapshots come from projectors (padding absent schema keys with ""
  // and dropping extra keys); compare raw Loro fields via readDocument instead.
  const response = await client.dispatch({ localId, method: "readDocument" });
  if (response.kind !== "documentRead") return false;
  return hasSameValues(
    extractStringFields(response.document.fields),
    wantedFields,
  );
}

async function isRestoredSession(
  client: EngineClient,
  localId: string,
  session: EngineDocumentSessionSnapshot,
  content: DocumentRestoreContent,
  beforeRowIds: ReadonlySet<string> | undefined,
): Promise<boolean> {
  if (
    session.text !== content.text ||
    !hasRestoredRows(session.rows, content.rows, beforeRowIds)
  ) {
    return false;
  }
  if (
    !(await rawFieldsMatchRestored(
      client,
      localId,
      session.documentKind,
      content.structuredFields,
    ))
  ) {
    return false;
  }
  const unrecoverable = await findUnrecoverableReplacedSlots(
    client,
    session,
    content,
  );
  return hasRestoredAttachments(
    session.attachments,
    content.attachments,
    unrecoverable,
  );
}

interface RestoredContent {
  readonly documentId: string | null;
  readonly isRestored: boolean;
}

interface EngineDocumentRestoreContext {
  readonly client: EngineClient;
  readonly getDocumentId: () => string | null;
  readonly getEngineSession: () => EngineDocumentSessionSnapshot | null;
  readonly getUserId: () => string | null;
  readonly localId: string;
  readonly openSession: () => Promise<EngineDocumentOpenOutcome>;
  readonly runExclusiveWhileClosed: <T>(work: () => Promise<T>) => Promise<T>;
}

/** Null: nobody wants the restore any more. */
export function restoreContentAcrossEngineLoss(
  ctx: EngineDocumentRestoreContext,
  content: DocumentRestoreContent,
  stillCurrent: () => boolean,
  onClosed: () => void,
  getBeforeRowIds: () => ReadonlySet<string> | undefined,
): Promise<RestoredContent | null> {
  return runAcrossEngineLoss<RestoredContent>({
    client: ctx.client,
    findDone: async () => {
      const outcome = await ctx.openSession();
      if (outcome === "engine-lost") {
        throw new EngineLostError(
          "No engine answered while reopening document.",
        );
      }
      if (outcome === "failed") {
        return { documentId: null, isRestored: false };
      }
      // Compare against raw engine state, never overlaid unsaved input.
      const session = ctx.getEngineSession();
      if (!session) return null;
      return (await isRestoredSession(
        ctx.client,
        ctx.localId,
        session,
        content,
        getBeforeRowIds(),
      ))
        ? {
            documentId: session.documentId ?? ctx.getDocumentId(),
            isRestored: true,
          }
        : null;
    },
    run: async () => {
      const response = await ctx.runExclusiveWhileClosed(() => {
        onClosed();
        const userId = ctx.getUserId();
        return ctx.client.dispatch({
          method: "restoreDocumentContent",
          params: {
            content: buildEngineRestorePayload(content),
            localId: ctx.localId,
            ...(userId ? { userId } : {}),
          },
        });
      });
      return response.kind === "documentContentRestored"
        ? { documentId: response.result.documentId ?? null, isRestored: true }
        : { documentId: null, isRestored: false };
    },
    stillCurrent,
  });
}
