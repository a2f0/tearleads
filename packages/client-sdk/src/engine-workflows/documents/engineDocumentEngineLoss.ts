import type { EngineDocumentSessionSnapshot } from "@tearleads/core/engine-wasm";
import { sha256Hex } from "@tearleads/crypto";
import { DEFAULT_DOCUMENT_KIND } from "../../data/documents/documentConstants";
import type { DocumentRestoreContent } from "../../data/documents/documentRestore";
import type { DocumentSummary } from "../../data/documents/documentSummary";
import type { EngineClient } from "../../engine";
import {
  EngineLostError,
  isEngineLostError,
} from "../../sqlite/engine-worker/engineLostError";
import { MAX_EDIT_ATTEMPTS } from "./engineDocumentEditRecovery";
import { loadEngineDocumentSummary } from "./engineDocumentQueries";
import {
  buildEngineRestorePayload,
  localAttachmentStorageKey,
} from "./engineDocumentStoreHelpers";
import type { EngineDocumentOpenOutcome } from "./engineDocumentStoreState";
import type { EngineDocumentFieldPatch } from "./engineDocumentTypedFields";

export const FIRST_ENGINE_WAIT_MS = 250;
export const MAX_ENGINE_WAIT_MS = 8_000;

/** Waits for another engine to take over, or for `delayMs`. */
export function waitForEngine(
  client: EngineClient,
  delayMs: number,
): Promise<void> {
  return new Promise((resolve) => {
    let unsubscribe: (() => void) | undefined;
    const done = () => {
      clearTimeout(timer);
      unsubscribe?.();
      resolve();
    };
    const timer = setTimeout(done, delayMs);
    unsubscribe = client.onEngineRestart?.(done);
  });
}

type DoneCheck<T> =
  | { readonly kind: "done"; readonly value: T }
  | { readonly kind: "cancelled" | "pending" };

function isStillCurrent(stillCurrent?: (() => boolean) | undefined): boolean {
  return !stillCurrent || stillCurrent();
}

/**
 * Asks `findDone` until an engine answers, waiting between lost engines without
 * burning a command attempt while the coordinator is still restarting.
 */
async function checkDoneAcrossEngineLoss<T>(input: {
  readonly client: EngineClient;
  readonly findDone: () => Promise<T | null>;
  readonly stillCurrent?: (() => boolean) | undefined;
}): Promise<DoneCheck<T>> {
  let delayMs = FIRST_ENGINE_WAIT_MS;
  for (;;) {
    try {
      const done = await input.findDone();
      return done !== null
        ? { kind: "done", value: done }
        : { kind: "pending" };
    } catch (error) {
      if (!isEngineLostError(error)) throw error;
      if (!isStillCurrent(input.stillCurrent)) {
        return { kind: "cancelled" };
      }
      await waitForEngine(input.client, delayMs);
      delayMs = Math.min(delayMs * 2, MAX_ENGINE_WAIT_MS);
    }
  }
}

/**
 * Runs a command that the engine carries out in one step. If the engine is lost
 * meanwhile, waits for the next engine to answer `findDone`, and only if the
 * step was not taken is the command sent again. Null: nobody wants it any more.
 */
async function runAcrossEngineLoss<T>(input: {
  readonly client: EngineClient;
  /** The command's result if its effect is in the database, or null. */
  readonly findDone: () => Promise<T | null>;
  readonly run: () => Promise<T>;
  readonly stillCurrent?: (() => boolean) | undefined;
}): Promise<T | null> {
  for (let attempt = 1; ; attempt += 1) {
    const check =
      attempt === 1
        ? ({ kind: "pending" } as const)
        : await checkDoneAcrossEngineLoss(input);
    if (check.kind === "done") return check.value;
    if (check.kind === "cancelled" || !isStillCurrent(input.stillCurrent)) {
      return null;
    }
    try {
      return await input.run();
    } catch (error) {
      if (attempt >= MAX_EDIT_ATTEMPTS || !isEngineLostError(error)) {
        throw error;
      }
    }
  }
}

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

async function isRestoredSession(
  client: EngineClient,
  session: EngineDocumentSessionSnapshot,
  content: DocumentRestoreContent,
  beforeRowIds: ReadonlySet<string> | undefined,
): Promise<boolean> {
  // Rust restore_document_content skips structured_fields on default notes.
  const fieldsMatch =
    session.documentKind === DEFAULT_DOCUMENT_KIND ||
    hasSameValues(session.structuredFields, content.structuredFields);
  if (
    session.text !== content.text ||
    !fieldsMatch ||
    !hasRestoredRows(session.rows, content.rows, beforeRowIds)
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
      // Compare against the raw reopened engine session, never overlaid input.
      const session = ctx.getEngineSession();
      if (!session) return null;
      return (await isRestoredSession(
        ctx.client,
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

interface RelinkedDocument {
  readonly containerId: string | null;
  readonly summary?: DocumentSummary | undefined;
}

/** Null: nobody wants the move any more. */
export function relinkDocumentAcrossEngineLoss(input: {
  readonly client: EngineClient;
  readonly containerId: string;
  readonly documentId: string | null;
  readonly localId: string;
  readonly stillCurrent?: (() => boolean) | undefined;
}): Promise<RelinkedDocument | null> {
  const { client, containerId, documentId, localId, stillCurrent } = input;
  return runAcrossEngineLoss<RelinkedDocument>({
    client,
    findDone: async () => {
      const summary = await loadEngineDocumentSummary(client, localId);
      if (summary?.containerId !== containerId) return null;
      const linkKey = summary.documentId ?? localId;
      const links = await client.dispatch({
        localId: linkKey,
        method: "listDocumentContainerLinks",
      });
      if (links.kind !== "documentContainerLinks") return null;
      // Synced documents store links under server documentId (`[containerId]`);
      // unsynced documents clear localId links to `[]` in write_relink_projections.
      const linksMatch =
        summary.documentId !== null
          ? links.containerIds.length === 1 &&
            links.containerIds[0] === containerId
          : links.containerIds.length === 0;
      return linksMatch ? { containerId, summary } : null;
    },
    run: async () => {
      const response = await client.dispatch({
        method: "relinkDocument",
        params: {
          ...(documentId ? { documentId } : {}),
          localId,
          replaceLinkedContainers: true,
          targetContainerId: containerId,
        },
      });
      return response.kind === "documentRelinked"
        ? { containerId: response.result.primaryContainerId }
        : { containerId: null };
    },
    stillCurrent,
  });
}

function rawFieldsHoldPatch(
  fields: Readonly<Record<string, unknown>>,
  patch: EngineDocumentFieldPatch,
): boolean {
  return Object.entries(patch).every(([key, value]) =>
    value === null ? !(key in fields) : fields[key] === value,
  );
}

/**
 * Checks via `readDocument` whether a lost `saveDocument` already persisted its
 * fields/text on the engine. Real Rust `save_document_core` preserves an
 * existing document's kind while writing raw Loro fields, so reopening the
 * session alone can still report the old kind even when the save landed.
 */
export async function findSavedDocumentUpgrade(input: {
  readonly beforeAlreadyMatched: boolean;
  readonly client: EngineClient;
  readonly expectedKind: string;
  readonly expectedText: string;
  readonly localId: string;
  readonly patch: EngineDocumentFieldPatch;
  readonly stillCurrent: () => boolean;
}): Promise<
  | { readonly actualKind: string; readonly kind: "done" }
  | { readonly kind: "cancelled" | "pending" }
> {
  const check = await checkDoneAcrossEngineLoss<string>({
    client: input.client,
    findDone: async () => {
      const response = await input.client.dispatch({
        localId: input.localId,
        method: "readDocument",
      });
      if (response.kind !== "documentRead") return null;
      const { documentKind, fields, text } = response.document;
      if (!rawFieldsHoldPatch(fields, input.patch)) return null;
      if (documentKind === input.expectedKind) return documentKind;
      if (!input.beforeAlreadyMatched && text === input.expectedText) {
        return documentKind;
      }
      return null;
    },
    stillCurrent: input.stillCurrent,
  });
  if (check.kind === "done") {
    return { actualKind: check.value, kind: "done" };
  }
  return check;
}
