import type {
  DocumentAttachmentStatus,
  DocumentAttachmentUpload,
  DocumentRestoreContent,
  DocumentRestoreOptions,
  DocumentSnapshot,
  DocumentStoreRelinkInput,
  DocumentSummary,
  EngineClient,
} from "@tearleads/client-sdk";
import type {
  EngineDocumentSessionEdit,
  EngineDocumentSessionSnapshot,
  EngineOpenDocumentSessionInput,
} from "@tearleads/core/engine-wasm";
import { loadEngineDocumentSummary } from "../../providers/engine/engineDocumentQueries";
import {
  buildEngineRestorePayload,
  localAttachmentStorageKey,
  prepareAttachmentUploadPayload,
  SEED_ATTACHMENT_BLOB_PREFIX,
} from "./engineDocumentStoreHelpers";

export interface EngineDocumentOpsContext {
  readonly applyEdit: (
    edit: EngineDocumentSessionEdit,
    options?: {
      readonly commitMode?: "deferRemoteSync" | "immediate" | "stageOnly";
      readonly stillCurrent?: (() => boolean) | undefined;
    },
  ) => Promise<boolean>;
  readonly applySessionSnapshot: (
    session: EngineDocumentSessionSnapshot,
  ) => void;
  readonly buildOpenParams: (
    overrideCreateIfMissing?: boolean,
  ) => EngineOpenDocumentSessionInput;
  readonly client: EngineClient;
  readonly closeSessionNow: () => Promise<void>;
  readonly ensureInitialized: () => Promise<boolean>;
  readonly getContainerId: () => string | null;
  readonly getDocumentId: () => string | null;
  readonly getSnapshot: () => DocumentSnapshot;
  readonly getStorageKeysBySlot: () => Readonly<Record<string, string>>;
  readonly getStatusBySlot: () => Readonly<
    Record<string, DocumentAttachmentStatus>
  >;
  readonly getUserId: () => string | null;
  readonly isRetained: () => boolean;
  readonly localId: string;
  readonly setAttachmentMeta: (
    storageKeys: Readonly<Record<string, string>>,
    statuses: Readonly<Record<string, DocumentAttachmentStatus>>,
  ) => void;
  readonly setContainerId: (containerId: string | null) => void;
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
  const nextKeys = { ...ctx.getStorageKeysBySlot() };
  for (const item of prepared) {
    await ctx.client.dispatch({
      bytes: item.bytes,
      method: "writeBlob",
      storageKey: item.storageKey,
    });
    nextKeys[item.attachment.slotId] = item.storageKey;
  }
  ctx.setAttachmentMeta(nextKeys, ctx.getStatusBySlot());
  await ctx.applyEdit({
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
  await ctx.client.dispatch({
    bytes: prepared.bytes,
    method: "writeBlob",
    storageKey: prepared.storageKey,
  });
  ctx.setAttachmentMeta(
    { ...ctx.getStorageKeysBySlot(), [slotId]: prepared.storageKey },
    ctx.getStatusBySlot(),
  );
  await ctx.applyEdit({
    attachment: prepared.attachment,
    kind: "replaceAttachment",
    settleDeferredInitialUpdate: true,
  });
}

async function probeRestoredAttachmentBlob(
  client: EngineClient,
  contentSha256: string,
): Promise<"failed" | "found" | "missing"> {
  const candidates = [
    localAttachmentStorageKey(contentSha256),
    `${SEED_ATTACHMENT_BLOB_PREFIX}${contentSha256}`,
  ];
  let errored = false;
  for (const candidate of candidates) {
    try {
      const blobRes = await client.dispatch({
        method: "readBlob",
        storageKey: candidate,
      });
      if (blobRes.kind === "blobRead" && blobRes.bytes !== null) {
        return "found";
      }
    } catch {
      errored = true;
    }
  }
  return errored ? "failed" : "missing";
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
    const status = await probeRestoredAttachmentBlob(client, att.contentSha256);
    if (status === "found") recoveredCount += 1;
    else if (status === "failed") failedCount += 1;
    else missingCount += 1;
  }
  return { failedCount, missingCount, recoveredCount };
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
  try {
    await ctx.closeSessionNow();
    const userId = ctx.getUserId();
    const restoreRes = await ctx.client.dispatch({
      method: "restoreDocumentContent",
      params: {
        content: buildEngineRestorePayload(content),
        localId: ctx.localId,
        ...(userId ? { userId } : {}),
      },
    });
    if (ctx.isRetained()) {
      await ctx.ensureInitialized();
    }
    if (restoreRes.kind !== "documentContentRestored") return false;
    if (content.attachments && options?.onAttachmentsRestored) {
      options.onAttachmentsRestored(
        await countRestoredAttachmentBlobs(ctx.client, content.attachments),
      );
    }
    return true;
  } catch {
    if (ctx.isRetained()) {
      await ctx.ensureInitialized();
    }
    return false;
  }
}

export async function runEngineRelinkDocument(
  ctx: EngineDocumentOpsContext,
  input: DocumentStoreRelinkInput,
): Promise<DocumentSummary | null> {
  if (input.stillCurrent && !input.stillCurrent()) return null;
  try {
    const resolvedDocId = input.documentId ?? ctx.getDocumentId();
    const response = await ctx.client.dispatch({
      method: "relinkDocument",
      params: {
        ...(resolvedDocId ? { documentId: resolvedDocId } : {}),
        localId: input.localId || ctx.localId,
        ...(input.containerId
          ? {
              replaceLinkedContainers: true,
              targetContainerId: input.containerId,
            }
          : {}),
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
    const knownKey = nextKeys[att.slotId];
    const candidates = knownKey
      ? [knownKey]
      : [
          localAttachmentStorageKey(att.contentSha256),
          `${SEED_ATTACHMENT_BLOB_PREFIX}${att.contentSha256}`,
        ];
    let matchedKey: string | null = null;
    for (const candidate of candidates) {
      const readRes = await ctx.client
        .dispatch({ method: "readBlob", storageKey: candidate })
        .catch(() => null);
      if (readRes?.kind === "blobRead" && readRes.bytes !== null) {
        matchedKey = candidate;
        break;
      }
    }
    if (matchedKey && nextKeys[att.slotId] !== matchedKey) {
      nextKeys[att.slotId] = matchedKey;
      delete nextStatuses[att.slotId];
      changed = true;
    }
  }
  if (changed) {
    ctx.setAttachmentMeta(nextKeys, nextStatuses);
  }
}

export function requestEngineDocumentSync(
  ctx: EngineDocumentOpsContext,
  includeAttachments: boolean,
): Promise<boolean> {
  const targetDocId = ctx.getSnapshot().documentId ?? ctx.getDocumentId();
  const containerId = ctx.getContainerId();
  if (targetDocId) {
    const docPromise = ctx.client.dispatch({
      documentId: targetDocId,
      localId: ctx.localId,
      method: "syncRequestDocumentSync",
    });
    if (includeAttachments) {
      void ctx.client
        .dispatch({
          documentId: targetDocId,
          localId: ctx.localId,
          method: "syncRequestAttachmentSync",
        })
        .catch(() => undefined);
    }
    return docPromise.then(
      () => true,
      () => false,
    );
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
