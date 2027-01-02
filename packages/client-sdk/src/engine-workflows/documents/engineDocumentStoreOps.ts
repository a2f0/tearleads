import type {
  EngineCheckedDocumentFile,
  EngineDocumentSessionSnapshot,
  EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import type {
  DocumentAttachmentStatus,
  DocumentAttachmentUpload,
} from "../../client";
import type { StoredDocumentKind } from "../../data/documents/documentKindTypes";
import type { DocumentRestoreContent } from "../../data/documents/documentRestore";
import type { DocumentSummary } from "../../data/documents/documentSummary";
import type { DomainScope } from "../../data/shared/domainScope";
import type { EngineClient } from "../../engine";
import type {
  DocumentRestoreOptions,
  DocumentSnapshot,
  DocumentStoreRelinkInput,
} from "../../stores/documents/types";
import { isEngineDocumentSyncSettled } from "../engineSyncStatus";
import { runEngineRemoteContainerMutation } from "../org/engineContainerRemoteWorkflow";
import { relinkDocumentAcrossEngineLoss } from "./engineDocumentEngineLoss";
import {
  checkEngineDocumentFiles,
  requestEngineAttachmentSync,
  runEngineCheckHeldAttachments,
} from "./engineDocumentHeldFiles";
import { loadEngineDocumentSummary } from "./engineDocumentQueries";
import { restoreContentAcrossEngineLoss } from "./engineDocumentRestoreLoss";
import { readAttachmentUpload } from "./engineDocumentStoreHelpers";
import type { EngineDocumentOpenOutcome } from "./engineDocumentStoreState";
import type { EngineDocumentFieldPatch } from "./engineDocumentTypedFields";
import type { EngineDocumentWriter } from "./engineDocumentWrites";

export interface EngineDocumentOpsContext {
  readonly applyEdit: EngineDocumentWriter["applyEdit"];
  /** Updates cached snapshot/session after a kind upgrade on an unretained store. */
  readonly applySavedKind: (
    kind: StoredDocumentKind,
    structuredFields: Readonly<Record<string, string>>,
  ) => void;
  readonly applySessionSnapshot: (
    session: EngineDocumentSessionSnapshot,
  ) => void;
  readonly client: EngineClient;
  readonly ensureInitialized: () => Promise<boolean>;
  /** Keeps the values of an edit, and shows that they are not stored. */
  readonly failTypedFields: (edit: number) => void;
  readonly getContainerId: () => string | null;
  readonly getDocumentId: () => string | null;
  readonly getDomainScope: () => DomainScope;
  readonly getEngineSession: () => EngineDocumentSessionSnapshot | null;
  readonly getSnapshot: () => DocumentSnapshot;
  readonly getStorageKeysBySlot: () => Readonly<Record<string, string>>;
  readonly getStatusBySlot: () => Readonly<
    Record<string, DocumentAttachmentStatus>
  >;
  readonly getUserId: () => string | null;
  readonly isDeferredBirth: () => boolean;
  readonly isOnline: () => boolean;
  readonly isSignedIn: () => boolean;
  readonly localId: string;
  readonly openForWriting: EngineDocumentWriter["openForWriting"];
  readonly openSession: () => Promise<EngineDocumentOpenOutcome>;
  /** For work that saves nothing, as in `DocumentInitializeOptions`. */
  readonly openToShow: () => Promise<boolean>;
  readonly refreshOpenSnapshot: () => Promise<void>;
  readonly runExclusiveWhileClosed: <T>(work: () => Promise<T>) => Promise<T>;
  readonly runWithSessionHeld: <T>(work: () => Promise<T>) => Promise<T>;
  readonly setAttachmentMeta: (
    storageKeys: Readonly<Record<string, string>>,
    statuses: Readonly<Record<string, DocumentAttachmentStatus>>,
  ) => void;
  readonly setContainerId: (containerId: string | null) => void;
  readonly settleDeferredInitialUpdate: () => Promise<void>;
  /** Shows the values at once if the document can take them. Returns the edit. */
  readonly showTypedFields: (
    kind: string,
    patch: EngineDocumentFieldPatch,
  ) => number;
  readonly showTypedText: EngineDocumentWriter["showTypedText"];
  /** The next snapshot to be shown holds the edit's values. */
  readonly storedTypedFields: (edit: number) => void;
  readonly unsavedFieldPatch: () => EngineDocumentFieldPatch;
  readonly withdrawTypedFields: (edit: number) => void;
  readonly writeTypedText: EngineDocumentWriter["writeTypedText"];
}

const FILES_NOT_TAKEN = "The document did not take the attached files.";

/**
 * Applies the edit that attaches files to `slotIds`. The engine stores the files
 * in the same step. Throws when they are not attached in the end, so the caller
 * can say so.
 */
async function attachFiles(
  ctx: EngineDocumentOpsContext,
  slotIds: ReadonlyArray<string>,
  edit: Parameters<EngineDocumentOpsContext["applyEdit"]>[0],
): Promise<void> {
  const isTaken = await ctx.applyEdit(edit, {
    // The slots have a file again, also if it is the one that was lost.
    onBeforeApplySnapshot: () =>
      ctx.setAttachmentMeta(
        ctx.getStorageKeysBySlot(),
        Object.fromEntries(
          Object.entries(ctx.getStatusBySlot()).filter(
            ([slotId]) => !slotIds.includes(slotId),
          ),
        ),
      ),
  });
  if (!isTaken) throw new Error(FILES_NOT_TAKEN);
}

export async function runEngineAttachFiles(
  ctx: EngineDocumentOpsContext,
  files: ReadonlyArray<DocumentAttachmentUpload>,
): Promise<void> {
  // Opening it stores a document that is still blank, so a file that cannot be
  // read has to fail before that.
  const attachments = await Promise.all(
    files.map((file) => readAttachmentUpload(file, crypto.randomUUID())),
  );
  const canWrite = await ctx.openForWriting(() => true);
  if (files.length === 0) {
    if (canWrite) await ctx.settleDeferredInitialUpdate();
    return;
  }
  if (!canWrite) throw new Error(FILES_NOT_TAKEN);
  const slotIds = attachments.map((attachment) => attachment.slotId);
  await attachFiles(ctx, slotIds, {
    attachments,
    kind: "addAttachments",
    settleDeferredInitialUpdate: true,
  });
}

export async function runEngineReplaceAttachment(
  ctx: EngineDocumentOpsContext,
  slotId: string,
  file: DocumentAttachmentUpload,
): Promise<void> {
  // First, as in `runEngineAttachFiles`.
  const attachment = await readAttachmentUpload(file, slotId);
  if (!(await ctx.openForWriting(() => true))) {
    throw new Error(FILES_NOT_TAKEN);
  }
  await attachFiles(ctx, [slotId], {
    attachment,
    kind: "replaceAttachment",
    settleDeferredInitialUpdate: true,
  });
}

/** What became of the files of a restored version. */
async function countRestoredFiles(
  ctx: EngineDocumentOpsContext,
  attachments: NonNullable<DocumentRestoreContent["attachments"]>,
): Promise<{
  readonly failedCount: number;
  readonly missingCount: number;
  readonly recoveredCount: number;
}> {
  const files = await checkEngineDocumentFiles(ctx, attachments).catch(
    () => null,
  );
  const count = (states: ReadonlyArray<EngineCheckedDocumentFile["state"]>) =>
    files?.filter(({ state }) => states.includes(state)).length ?? 0;
  return {
    failedCount: files ? count(["unreadable"]) : attachments.length,
    missingCount: count(["lost", "not-yet-here"]),
    recoveredCount: count(["held"]),
  };
}

type RestoredAttachment = NonNullable<
  DocumentRestoreContent["attachments"]
>[number];

async function recoverMissingRestoredAttachments(
  ctx: EngineDocumentOpsContext,
  missing: ReadonlyArray<RestoredAttachment>,
  documentId: string | null,
): Promise<boolean> {
  if (!documentId || missing.length === 0) return false;
  try {
    await runEngineRemoteContainerMutation(ctx.client, {
      attachments: missing.map((att) => ({
        byteLength: att.byteLength,
        contentSha256: att.contentSha256,
        ...(att.mimeType ? { mimeType: att.mimeType } : {}),
        name: att.name,
        slotId: att.slotId,
      })),
      documentId,
      localId: ctx.localId,
      operation: "recoverDetachedAttachments",
    });
    return true;
  } catch {
    // Best-effort grace-period recovery; offline/unauthenticated restores keep local state.
    return false;
  }
}

/**
 * Fetches the old file of every slot that names another one by now. The restore
 * changes such an entry only if the old file is on this device.
 */
async function recoverReplacedFiles(
  ctx: EngineDocumentOpsContext,
  restored: ReadonlyArray<RestoredAttachment>,
): Promise<void> {
  const { attachments, documentId } = ctx.getSnapshot();
  const isReplaced = (target: RestoredAttachment) =>
    attachments.some(
      (live) =>
        live.slotId === target.slotId &&
        live.contentSha256 !== target.contentSha256,
    );
  await recoverMissingRestoredAttachments(
    ctx,
    restored.filter(isReplaced),
    documentId ?? ctx.getDocumentId(),
  );
}

/** Fetches the files of the slots that the restore brought back. */
async function recoverReturnedFiles(
  ctx: EngineDocumentOpsContext,
  returned: ReadonlyArray<RestoredAttachment>,
  restoredDocumentId: string | null | undefined,
): Promise<void> {
  if (returned.length === 0) return;
  const documentId =
    restoredDocumentId ?? ctx.getSnapshot().documentId ?? ctx.getDocumentId();
  if (
    documentId &&
    (await recoverMissingRestoredAttachments(ctx, returned, documentId))
  ) {
    await requestEngineAttachmentSync(ctx, documentId);
  }
  await runEngineCheckHeldAttachments(ctx);
}

export async function runEngineRestoreDocumentContent(
  ctx: EngineDocumentOpsContext,
  content: DocumentRestoreContent,
  options?: DocumentRestoreOptions | undefined,
): Promise<boolean> {
  const isCurrent = () => !options?.stillCurrent || options.stillCurrent();
  const mayRestore = () => ctx.getSnapshot().canWrite && isCurrent();
  if (!isCurrent()) return false;
  const ready = await ctx.ensureInitialized();
  if (!ready || !mayRestore()) return false;
  const targetAttachments = content.attachments ?? [];
  let liveBeforeRestore: DocumentSnapshot["attachments"] | null = null;
  let beforeRowIds: ReadonlySet<string> | undefined;
  try {
    await recoverReplacedFiles(ctx, targetAttachments);
    if (!mayRestore()) return false;
    const restored = await restoreContentAcrossEngineLoss(
      ctx,
      content,
      mayRestore,
      () => {
        // A repeated command finds what the first one may have changed.
        if (liveBeforeRestore === null) {
          const source = ctx.getEngineSession() ?? ctx.getSnapshot();
          liveBeforeRestore = source.attachments;
          beforeRowIds = new Set(source.rows.map((row) => row.id));
        }
      },
      () => beforeRowIds,
    );
    if (!restored?.isRestored) return false;
    const liveBefore = liveBeforeRestore ?? ctx.getSnapshot().attachments;
    const returned = targetAttachments.filter(
      (target) => !liveBefore.some((live) => live.slotId === target.slotId),
    );
    await recoverReturnedFiles(ctx, returned, restored.documentId);
    if (content.attachments && options?.onAttachmentsRestored) {
      options.onAttachmentsRestored(
        await countRestoredFiles(ctx, content.attachments),
      );
    }
    return true;
  } catch {
    return false;
  }
}

export async function runEngineRelinkDocument(
  ctx: EngineDocumentOpsContext,
  input: DocumentStoreRelinkInput,
): Promise<DocumentSummary | null> {
  if (input.stillCurrent && !input.stillCurrent()) return null;
  if (!input.containerId) return null;
  try {
    const localId = input.localId || ctx.localId;
    const movedTo = await relinkDocumentAcrossEngineLoss({
      client: ctx.client,
      containerId: input.containerId,
      documentId: input.documentId ?? ctx.getDocumentId(),
      localId,
      stillCurrent: input.stillCurrent,
    });
    if (!movedTo?.containerId) return null;
    ctx.setContainerId(movedTo.containerId);
    return movedTo.summary ?? loadEngineDocumentSummary(ctx.client, localId);
  } catch {
    return null;
  }
}

export async function requestEngineDocumentSync(
  ctx: EngineDocumentOpsContext,
  includeAttachments: boolean,
  ifNeeded = false,
): Promise<boolean> {
  const targetDocId = ctx.getSnapshot().documentId ?? ctx.getDocumentId();
  const containerId = ctx.getContainerId();
  if (targetDocId) {
    const docOk = await ctx.client
      .dispatch({
        documentId: targetDocId,
        ...(ifNeeded ? { ifNeeded: true } : {}),
        localId: ctx.localId,
        method: "syncRequestDocumentSync",
      })
      .then(
        () => true,
        () => false,
      );
    if (includeAttachments) {
      await requestEngineAttachmentSync(ctx, targetDocId);
    }
    return docOk;
  }
  if (ifNeeded) {
    // Local-only documents already enqueue `LocalIntents` on commit/recovery;
    // do not force a container document-lane crawl (`POST /containers/documents/query`).
    return true;
  }
  return ctx.client
    .dispatch({
      ...(containerId ? { containerId } : {}),
      method: "syncNow",
    })
    .then(
      () => true,
      () => false,
    );
}

function waitForDocSyncSettlement(
  ctx: EngineDocumentOpsContext,
  documentId: string | null,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let unsubscribe = () => {};
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      unsubscribe();
      signal?.removeEventListener("abort", onAbort);
      resolve(ok);
    };
    const onAbort = () => finish(false);
    const evaluate = (status: EngineWasmSyncStatus) => {
      if (!isEngineDocumentSyncSettled(status, ctx.localId, documentId)) return;
      finish(status.lifecycle === "active" && status.authenticated);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    unsubscribe = ctx.client.onSyncStatus(evaluate);
    void ctx.client
      .dispatch({ method: "syncStatus" })
      .then((res) => {
        if (settled) return;
        if (res.kind !== "syncStatus") {
          finish(true);
          return;
        }
        evaluate(res.status);
      })
      .catch(() => finish(true));
  });
}

export async function requestEngineDocumentSyncAndWait(
  ctx: EngineDocumentOpsContext,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  return ctx.runWithSessionHeld(async () => {
    await ctx.openToShow();
    if (signal?.aborted) return false;
    const dispatched = await requestEngineDocumentSync(ctx, true, false);
    if (!dispatched || signal?.aborted) return false;
    const targetDocId = ctx.getSnapshot().documentId ?? ctx.getDocumentId();
    const settled = await waitForDocSyncSettlement(ctx, targetDocId, signal);
    if (signal?.aborted) return false;
    await ctx.openToShow();
    if (signal?.aborted) return false;
    await ctx.refreshOpenSnapshot();
    return settled;
  });
}
