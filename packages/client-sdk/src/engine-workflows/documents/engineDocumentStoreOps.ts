import type {
  EngineDocumentSessionSnapshot,
  EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import { sha256Hex } from "@tearleads/crypto";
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
  requestEngineAttachmentSync,
  runEngineCheckHeldAttachments,
} from "./engineDocumentHeldFiles";
import { loadEngineDocumentSummary } from "./engineDocumentQueries";
import { restoreContentAcrossEngineLoss } from "./engineDocumentRestoreLoss";
import {
  prepareAttachmentUploadPayload,
  probeEngineAttachmentBlobKey,
} from "./engineDocumentStoreHelpers";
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
  readonly getRecordedStorageKey: (slotId: string) => string | undefined;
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

type PreparedAttachment = Awaited<
  ReturnType<typeof prepareAttachmentUploadPayload>
>;

async function writeAttachmentFile(
  client: EngineClient,
  file: PreparedAttachment,
): Promise<void> {
  await client.dispatch({
    bytes: file.bytes,
    method: "writeBlob",
    storageKey: file.storageKey,
  });
}

/** Whether the stored file holds exactly the content that its name promises. */
async function attachmentFileIsStored(
  client: EngineClient,
  file: PreparedAttachment,
): Promise<boolean> {
  const read = await client.dispatch({
    method: "readBlob",
    storageKey: file.storageKey,
  });
  return (
    read.kind === "blobRead" &&
    read.bytes !== null &&
    sha256Hex(read.bytes) === file.attachment.contentSha256
  );
}

const FILES_NOT_TAKEN = "The document did not take the attached files.";

/** Stores lost files again. False: none was lost, or one cannot be kept. */
async function storeLostFiles(
  client: EngineClient,
  files: ReadonlyArray<PreparedAttachment>,
): Promise<boolean> {
  let lostFile = false;
  for (const file of files) {
    if (await attachmentFileIsStored(client, file)) continue;
    lostFile = true;
    await writeAttachmentFile(client, file);
    if (!(await attachmentFileIsStored(client, file))) return false;
  }
  return lostFile;
}

/**
 * Stores `files` and applies the edit that names them. The slots get their new
 * storage keys with the edit, so a refused one leaves them with their old files.
 *
 * Notes with the same file share it, so a sync pass or a deleted note can give up
 * the last row that names it in between, and the file goes. The engine then
 * refuses the edit without storing anything: store the lost files again and
 * repeat it once.
 *
 * Throws when the files are not attached in the end, so the caller can say so.
 */
async function storeFilesAndApplyEdit(
  ctx: EngineDocumentOpsContext,
  files: ReadonlyArray<PreparedAttachment>,
  edit: Parameters<EngineDocumentOpsContext["applyEdit"]>[0],
): Promise<void> {
  const slotIds = new Set(files.map((file) => file.attachment.slotId));
  const options = {
    onBeforeApplySnapshot: () =>
      ctx.setAttachmentMeta(
        {
          ...ctx.getStorageKeysBySlot(),
          ...Object.fromEntries(
            files.map((file) => [file.attachment.slotId, file.storageKey]),
          ),
        },
        Object.fromEntries(
          Object.entries(ctx.getStatusBySlot()).filter(
            ([slotId]) => !slotIds.has(slotId),
          ),
        ),
      ),
  };
  for (const file of files) await writeAttachmentFile(ctx.client, file);
  let taken: boolean;
  try {
    taken = await ctx.applyEdit(edit, options);
  } catch (error) {
    const restored = await storeLostFiles(ctx.client, files).catch(() => false);
    if (!restored) throw error;
    taken = await ctx.applyEdit(edit, options);
  }
  if (!taken) throw new Error(FILES_NOT_TAKEN);
}

export async function runEngineAttachFiles(
  ctx: EngineDocumentOpsContext,
  files: ReadonlyArray<DocumentAttachmentUpload>,
): Promise<void> {
  // Opening it stores a document that is still blank, so a file that cannot be
  // read has to fail before that.
  const prepared = await Promise.all(
    files.map((file) =>
      prepareAttachmentUploadPayload(file, crypto.randomUUID()),
    ),
  );
  const canWrite = await ctx.openForWriting(() => true);
  if (files.length === 0) {
    if (canWrite) await ctx.settleDeferredInitialUpdate();
    return;
  }
  if (!canWrite) throw new Error(FILES_NOT_TAKEN);
  await storeFilesAndApplyEdit(ctx, prepared, {
    attachments: prepared.map((item) => item.attachment),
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
  const prepared = await prepareAttachmentUploadPayload(file, slotId);
  if (!(await ctx.openForWriting(() => true))) {
    throw new Error(FILES_NOT_TAKEN);
  }
  await storeFilesAndApplyEdit(ctx, [prepared], {
    attachment: prepared.attachment,
    kind: "replaceAttachment",
    settleDeferredInitialUpdate: true,
  });
}

async function countRestoredAttachmentBlobs(
  client: EngineClient,
  attachments: NonNullable<DocumentRestoreContent["attachments"]>,
): Promise<{
  readonly failedCount: number;
  readonly missingCount: number;
  readonly recoveredCount: number;
}> {
  let recoveredCount = 0;
  let missingCount = 0;
  let failedCount = 0;
  for (const att of attachments) {
    const probe = await probeEngineAttachmentBlobKey(client, att.contentSha256);
    if (probe.status === "found") recoveredCount += 1;
    else if (probe.status === "failed") failedCount += 1;
    else missingCount += 1;
  }
  return { failedCount, missingCount, recoveredCount };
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
        await countRestoredAttachmentBlobs(ctx.client, content.attachments),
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
    await ctx.ensureInitialized();
    if (signal?.aborted) return false;
    const dispatched = await requestEngineDocumentSync(ctx, true, false);
    if (!dispatched || signal?.aborted) return false;
    const targetDocId = ctx.getSnapshot().documentId ?? ctx.getDocumentId();
    const settled = await waitForDocSyncSettlement(ctx, targetDocId, signal);
    if (signal?.aborted) return false;
    await ctx.ensureInitialized();
    if (signal?.aborted) return false;
    await ctx.refreshOpenSnapshot();
    return settled;
  });
}
