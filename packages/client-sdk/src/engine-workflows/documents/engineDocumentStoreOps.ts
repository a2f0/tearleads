import type {
  EngineDocumentSessionEdit,
  EngineDocumentSessionSnapshot,
  EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import { sha256Hex } from "@tearleads/crypto";
import type {
  DocumentAttachmentStatus,
  DocumentAttachmentUpload,
} from "../../client";
import type { DocumentRestoreContent } from "../../data/documents/documentRestore";
import type { DocumentSummary } from "../../data/documents/documentSummary";
import type { EngineClient } from "../../engine";
import type {
  DocumentRestoreOptions,
  DocumentSnapshot,
  DocumentStoreRelinkInput,
} from "../../stores/documents/types";
import { isEngineDocumentSyncSettled } from "../engineSyncStatus";
import { runEngineRemoteContainerMutation } from "../org/engineContainerRemoteWorkflow";
import { loadEngineDocumentSummary } from "./engineDocumentQueries";
import {
  buildEngineRestorePayload,
  prepareAttachmentUploadPayload,
  probeEngineAttachmentBlobKey,
} from "./engineDocumentStoreHelpers";

export interface EngineDocumentOpsContext {
  readonly applyEdit: (
    edit: EngineDocumentSessionEdit,
    options?: {
      readonly commitMode?: "deferRemoteSync" | "immediate" | "stageOnly";
      readonly onBeforeApplySnapshot?: (() => void) | undefined;
      readonly stillCurrent?: (() => boolean) | undefined;
    },
  ) => Promise<boolean>;
  readonly applySessionSnapshot: (
    session: EngineDocumentSessionSnapshot,
  ) => void;
  readonly beginOptimisticFields: (
    kind: string,
    patch: Readonly<Record<string, string | null>>,
  ) => number | null;
  readonly beginOptimisticText: (value: string) => number | null;
  readonly clearOptimisticFields: (seq: number) => void;
  readonly clearOptimisticText: (seq: number) => void;
  readonly client: EngineClient;
  readonly ensureInitialized: () => Promise<boolean>;
  readonly getContainerId: () => string | null;
  readonly getDocumentId: () => string | null;
  readonly getSnapshot: () => DocumentSnapshot;
  readonly getStorageKeysBySlot: () => Readonly<Record<string, string>>;
  readonly getStatusBySlot: () => Readonly<
    Record<string, DocumentAttachmentStatus>
  >;
  readonly getUserId: () => string | null;
  readonly isDeferredBirth: () => boolean;
  readonly isLatestOptimisticText: (seq: number) => boolean;
  readonly localId: string;
  readonly refreshOpenSnapshot: () => Promise<void>;
  readonly runExclusiveWhileClosed: <T>(work: () => Promise<T>) => Promise<T>;
  readonly setAttachmentMeta: (
    storageKeys: Readonly<Record<string, string>>,
    statuses: Readonly<Record<string, DocumentAttachmentStatus>>,
  ) => void;
  readonly setContainerId: (containerId: string | null) => void;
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
  const options = {
    onBeforeApplySnapshot: () =>
      ctx.setAttachmentMeta(
        {
          ...ctx.getStorageKeysBySlot(),
          ...Object.fromEntries(
            files.map((file) => [file.attachment.slotId, file.storageKey]),
          ),
        },
        ctx.getStatusBySlot(),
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
  if (!taken) throw new Error("The document did not take the attached files.");
}

export async function runEngineAttachFiles(
  ctx: EngineDocumentOpsContext,
  files: ReadonlyArray<DocumentAttachmentUpload>,
): Promise<void> {
  const ready = await ctx.ensureInitialized();
  if (!ready || !ctx.getSnapshot().canWrite) return;
  if (files.length === 0) {
    const settled = await ctx.client.dispatch({
      method: "applyDocumentSessionEdit",
      params: { action: "settleDeferredInitialUpdate", localId: ctx.localId },
    });
    if (settled.kind === "documentSessionSnapshot") {
      ctx.applySessionSnapshot(settled.snapshot);
    }
    return;
  }
  const prepared = await Promise.all(
    files.map((file) =>
      prepareAttachmentUploadPayload(file, crypto.randomUUID()),
    ),
  );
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
  const ready = await ctx.ensureInitialized();
  if (!ready || !ctx.getSnapshot().canWrite) return;
  const prepared = await prepareAttachmentUploadPayload(file, slotId);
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

async function recoverMissingRestoredAttachments(
  ctx: EngineDocumentOpsContext,
  missing: ReadonlyArray<
    NonNullable<DocumentRestoreContent["attachments"]>[number]
  >,
  documentId: string | null,
): Promise<void> {
  if (!documentId || missing.length === 0) return;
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
    await ctx.client
      .dispatch({
        documentId,
        localId: ctx.localId,
        method: "syncRequestAttachmentSync",
      })
      .catch(() => undefined);
  } catch {
    // Best-effort grace-period recovery; offline/unauthenticated restores keep local state.
  }
}

export async function runEngineRestoreDocumentContent(
  ctx: EngineDocumentOpsContext,
  content: DocumentRestoreContent,
  options?: DocumentRestoreOptions | undefined,
): Promise<boolean> {
  if (options?.stillCurrent && !options.stillCurrent()) return false;
  const ready = await ctx.ensureInitialized();
  if (!ready || !ctx.getSnapshot().canWrite) return false;
  if (options?.stillCurrent && !options.stillCurrent()) return false;
  let liveBeforeRestore = ctx.getSnapshot().attachments;
  try {
    const restoreRes = await ctx.runExclusiveWhileClosed(() => {
      liveBeforeRestore = ctx.getSnapshot().attachments;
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
    if (restoreRes.kind !== "documentContentRestored") return false;
    if (content.attachments) {
      const missingBeforeRestore = content.attachments.filter(
        (target) =>
          !liveBeforeRestore.some(
            (live) =>
              live.slotId === target.slotId &&
              live.contentSha256 === target.contentSha256,
          ),
      );
      const targetDocId =
        restoreRes.result.documentId ??
        ctx.getSnapshot().documentId ??
        ctx.getDocumentId();
      await recoverMissingRestoredAttachments(
        ctx,
        missingBeforeRestore,
        targetDocId,
      );
      if (missingBeforeRestore.length > 0) {
        await runEngineCheckHeldAttachments(ctx);
      }
      if (options?.onAttachmentsRestored) {
        options.onAttachmentsRestored(
          await countRestoredAttachmentBlobs(ctx.client, content.attachments),
        );
      }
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
    const resolvedDocId = input.documentId ?? ctx.getDocumentId();
    const response = await ctx.client.dispatch({
      method: "relinkDocument",
      params: {
        ...(resolvedDocId ? { documentId: resolvedDocId } : {}),
        localId: input.localId || ctx.localId,
        replaceLinkedContainers: true,
        targetContainerId: input.containerId,
      },
    });
    if (response.kind !== "documentRelinked") return null;
    ctx.setContainerId(response.result.primaryContainerId);
    return loadEngineDocumentSummary(ctx.client, input.localId || ctx.localId);
  } catch {
    return null;
  }
}

export async function runEngineCheckHeldAttachments(
  ctx: EngineDocumentOpsContext,
): Promise<void> {
  const attachments = ctx.getSnapshot().attachments;
  if (attachments.length === 0) return;
  let changed = false;
  const nextKeys = { ...ctx.getStorageKeysBySlot() };
  const nextStatuses = { ...ctx.getStatusBySlot() };
  for (const att of attachments) {
    const probe = await probeEngineAttachmentBlobKey(
      ctx.client,
      att.contentSha256,
      nextKeys[att.slotId],
    );
    if (probe.status === "found" && nextKeys[att.slotId] !== probe.storageKey) {
      nextKeys[att.slotId] = probe.storageKey;
      delete nextStatuses[att.slotId];
      changed = true;
    }
  }
  if (changed) {
    ctx.setAttachmentMeta(nextKeys, nextStatuses);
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
      await ctx.client
        .dispatch({
          documentId: targetDocId,
          localId: ctx.localId,
          method: "syncRequestAttachmentSync",
        })
        .catch(() => undefined);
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
  await ctx.ensureInitialized();
  if (signal?.aborted) return false;
  const dispatched = await requestEngineDocumentSync(ctx, true, false);
  if (!dispatched || signal?.aborted) return false;
  const targetDocId = ctx.getSnapshot().documentId ?? ctx.getDocumentId();
  const settled = await waitForDocSyncSettlement(ctx, targetDocId, signal);
  if (signal?.aborted) return false;
  await ctx.refreshOpenSnapshot();
  return settled;
}
