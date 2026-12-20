import { sha256Hex } from "@tearleads/crypto";
import type { DocumentRestoreContent } from "../../data/documents/documentRestore";
import type { EngineClient } from "../../engine";
import { isEngineLostError } from "../../sqlite/engine-worker/engineLostError";
import type { DocumentSnapshot } from "../../stores/documents/types";
import { MAX_EDIT_ATTEMPTS } from "./engineDocumentEditRecovery";
import {
  buildEngineRestorePayload,
  localAttachmentStorageKey,
} from "./engineDocumentStoreHelpers";

/**
 * Runs a command that the engine carries out in one step. If the engine is lost
 * meanwhile, `findDone` asks the next one whether the step was taken, and only
 * if not is the command sent again. Null: nobody wants it any more.
 */
export async function runAcrossEngineLoss<T>(input: {
  /** The command's result if its effect is in the database, or null. */
  readonly findDone: () => Promise<T | null>;
  readonly run: () => Promise<T>;
  readonly stillCurrent?: (() => boolean) | undefined;
}): Promise<T | null> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      const done = attempt === 1 ? null : await input.findDone();
      if (done !== null) return done;
      if (input.stillCurrent && !input.stillCurrent()) return null;
      return await input.run();
    } catch (error) {
      if (attempt >= MAX_EDIT_ATTEMPTS || !isEngineLostError(error))
        throw error;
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
  held: DocumentSnapshot["rows"],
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

interface RestoredContentCheckOptions {
  readonly beforeRowIds?: ReadonlySet<string> | undefined;
  readonly unrecoverableReplacedSlots?: ReadonlySet<string> | undefined;
}

/** Whether the document is what a restore of `content` makes of it. */
function holdsRestoredContent(
  { attachments, rows, structuredFields, text }: DocumentSnapshot,
  content: DocumentRestoreContent,
  options?: RestoredContentCheckOptions | undefined,
): boolean {
  const wantedFiles = content.attachments;
  const unrecoverable = options?.unrecoverableReplacedSlots;
  const hasFiles =
    wantedFiles === undefined ||
    wantedFiles.every((wanted) =>
      attachments.some(
        (held) =>
          held.slotId === wanted.slotId &&
          (held.contentSha256 === wanted.contentSha256 ||
            Boolean(unrecoverable?.has(wanted.slotId))),
      ),
    );
  return (
    text === content.text &&
    hasSameValues(structuredFields, content.structuredFields) &&
    hasRestoredRows(rows, content.rows, options?.beforeRowIds) &&
    hasFiles
  );
}

/**
 * Slots whose historical file was replaced and is not intact locally. Restore
 * keeps the newer file on those slots instead of pointing at a missing blob.
 */
async function findUnrecoverableReplacedSlots(
  client: EngineClient,
  snapshot: DocumentSnapshot,
  content: DocumentRestoreContent,
): Promise<ReadonlySet<string>> {
  const unrecoverable = new Set<string>();
  const wantedFiles = content.attachments;
  if (!wantedFiles) return unrecoverable;
  for (const wanted of wantedFiles) {
    const held = snapshot.attachments.find(
      (entry) => entry.slotId === wanted.slotId,
    );
    if (!held || held.contentSha256 === wanted.contentSha256) continue;
    const response = await client.dispatch({
      method: "readBlob",
      storageKey: localAttachmentStorageKey(wanted.contentSha256),
    });
    const intact =
      response.kind === "blobRead" &&
      response.bytes !== null &&
      sha256Hex(response.bytes) === wanted.contentSha256;
    if (!intact) unrecoverable.add(wanted.slotId);
  }
  return unrecoverable;
}

async function isRestoredSnapshot(
  client: EngineClient,
  snapshot: DocumentSnapshot,
  content: DocumentRestoreContent,
  beforeRowIds: ReadonlySet<string> | undefined,
): Promise<boolean> {
  if (
    snapshot.text !== content.text ||
    !hasSameValues(snapshot.structuredFields, content.structuredFields) ||
    !hasRestoredRows(snapshot.rows, content.rows, beforeRowIds)
  ) {
    return false;
  }
  const unrecoverableReplacedSlots = await findUnrecoverableReplacedSlots(
    client,
    snapshot,
    content,
  );
  return holdsRestoredContent(snapshot, content, {
    beforeRowIds,
    unrecoverableReplacedSlots,
  });
}

interface RestoredContent {
  readonly documentId: string | null;
  readonly isRestored: boolean;
}

interface EngineDocumentRestoreContext {
  readonly client: EngineClient;
  readonly ensureInitialized: () => Promise<boolean>;
  readonly getDocumentId: () => string | null;
  readonly getSnapshot: () => DocumentSnapshot;
  readonly getUserId: () => string | null;
  readonly localId: string;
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
    findDone: async () => {
      const isOpen = await ctx.ensureInitialized();
      if (!isOpen) return null;
      const snapshot = ctx.getSnapshot();
      return (await isRestoredSnapshot(
        ctx.client,
        snapshot,
        content,
        getBeforeRowIds(),
      ))
        ? {
            documentId: snapshot.documentId ?? ctx.getDocumentId(),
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
