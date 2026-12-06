import {
  type DocumentAttachment,
  getDocumentAttachments,
} from "../../../../data/documents/documentContent";
import { attachmentContentSha256 } from "../../../../workflows/blobs";
import { recoverDetachedDocumentAttachmentBlobsFromService } from "../../../../workflows/blobs/blobAttachmentService";
import { createPrincipalPolicyOperation } from "../../../../workflows/principals/principalPolicyService";
import { unwrapSecretKeysFromRuntimeCrypto } from "../../../../workflows/shared/runtimeInput";
import type {
  DocumentAttachmentRestoreResult,
  DocumentRestoreOptions,
} from "../../types";
import { replaceAttachmentInDocumentStore } from "../attachments";
import {
  canAttachFiles,
  canWriteDocument,
  type DocumentStoreState,
} from "../state";

function attachmentMatchesLive(
  liveBySlot: ReadonlyMap<string, DocumentAttachment>,
  target: DocumentAttachment,
): boolean {
  const live = liveBySlot.get(target.slotId);
  return live !== undefined && live.contentSha256 === target.contentSha256;
}

async function tryReadLocalAttachmentBytes(
  state: DocumentStoreState,
  target: DocumentAttachment,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const storageKey = state.attachmentStorageKeyBySlotId[target.slotId];
  if (!storageKey) return null;
  try {
    const bytes = await state.runtime.infra.blobStore.readBytes(storageKey);
    if (!bytes || bytes.byteLength !== target.byteLength) return null;
    return (await attachmentContentSha256(bytes)) === target.contentSha256
      ? bytes
      : null;
  } catch {
    return null;
  }
}

async function recoverMissingBytesForRestore(
  state: DocumentStoreState,
  missing: ReadonlyArray<DocumentAttachment>,
  stillCurrent: () => boolean,
): Promise<
  Array<{
    readonly attachment: DocumentAttachment;
    readonly bytes: Uint8Array<ArrayBuffer>;
  }>
> {
  const recovered: Array<{
    readonly attachment: DocumentAttachment;
    readonly bytes: Uint8Array<ArrayBuffer>;
  }> = [];
  const needRemote: DocumentAttachment[] = [];

  for (const attachment of missing) {
    if (!stillCurrent()) return [];
    const localBytes = await tryReadLocalAttachmentBytes(state, attachment);
    if (localBytes) {
      recovered.push({ attachment, bytes: localBytes });
    } else {
      needRemote.push(attachment);
    }
  }

  const documentId = state.record?.documentId ?? null;
  const runtime = state.runtime;
  if (
    needRemote.length === 0 ||
    !stillCurrent() ||
    !documentId ||
    !runtime.state.online ||
    !runtime.auth.isAuthenticated ||
    unwrapSecretKeysFromRuntimeCrypto(runtime.crypto) === null
  ) {
    return recovered;
  }

  const remoteRecovered =
    await recoverDetachedDocumentAttachmentBlobsFromService(
      runtime.blobAttachments,
      {
        attachments: needRemote,
        documentId,
        resolveProjectionUserKey: state.resolveProjectionUserKey,
        stillCurrent,
        warmReferencedPrincipalPolicies: runtime.principalPolicies.createWarmer(
          {
            operation: createPrincipalPolicyOperation(),
            preferLocalCurrent: true,
          },
        ),
      },
    );
  for (const item of remoteRecovered) {
    recovered.push({ attachment: item.attachment, bytes: item.bytes });
  }
  return recovered;
}

async function reattachRecoveredAttachments(input: {
  readonly recovered: ReadonlyArray<{
    readonly attachment: DocumentAttachment;
    readonly bytes: Uint8Array<ArrayBuffer>;
  }>;
  readonly scheduleSync: () => void;
  readonly state: DocumentStoreState;
  readonly stillCurrent: () => boolean;
}): Promise<number> {
  const { recovered, scheduleSync, state, stillCurrent } = input;
  let recoveredCount = 0;
  for (const { attachment, bytes } of recovered) {
    if (!stillCurrent() || !state.doc) break;
    const currentLive = new Map(
      getDocumentAttachments(state.doc).map((item) => [item.slotId, item]),
    );
    if (attachmentMatchesLive(currentLive, attachment)) {
      recoveredCount += 1;
      continue;
    }
    await replaceAttachmentInDocumentStore(
      state,
      scheduleSync,
      attachment.slotId,
      {
        bytes,
        mimeType: attachment.mimeType,
        name: attachment.name,
      },
      { stillCurrent },
    );
    if (
      state.doc &&
      attachmentMatchesLive(
        new Map(
          getDocumentAttachments(state.doc).map((item) => [item.slotId, item]),
        ),
        attachment,
      )
    ) {
      recoveredCount += 1;
    }
  }
  return recoveredCount;
}

/**
 * Best-effort restores attachments listed in a history stop that are currently
 * missing (or replaced) in the live document, first from verified local blob
 * bytes and otherwise from the API's retention grace period. Never deletes
 * unrelated live attachments, and re-attaches recovered bytes through the
 * normal slot write path so they upload with a fresh DEK wrapped to current
 * post-revocation container KEKs.
 */
export async function restoreMissingDocumentAttachments(
  state: DocumentStoreState,
  scheduleSync: () => void,
  targetAttachments: ReadonlyArray<DocumentAttachment>,
  expectedLocalWriteGeneration: number,
  options: DocumentRestoreOptions,
): Promise<DocumentAttachmentRestoreResult> {
  const callerAttachmentGuard =
    options.attachmentStillCurrent ?? options.stillCurrent;
  const stillCurrent = () =>
    state.localWriteGeneration === expectedLocalWriteGeneration &&
    callerAttachmentGuard?.() !== false &&
    state.doc !== null &&
    canWriteDocument(state) &&
    canAttachFiles(state);

  if (targetAttachments.length === 0 || !state.doc) {
    return { failedCount: 0, missingCount: 0, recoveredCount: 0 };
  }

  const liveBySlot = new Map(
    getDocumentAttachments(state.doc).map((attachment) => [
      attachment.slotId,
      attachment,
    ]),
  );
  const missing = targetAttachments.filter(
    (target) => !attachmentMatchesLive(liveBySlot, target),
  );
  if (missing.length === 0) {
    return { failedCount: 0, missingCount: 0, recoveredCount: 0 };
  }
  if (!stillCurrent()) {
    return {
      failedCount: missing.length,
      missingCount: missing.length,
      recoveredCount: 0,
    };
  }

  const recovered = await recoverMissingBytesForRestore(
    state,
    missing,
    stillCurrent,
  );
  const recoveredCount = await reattachRecoveredAttachments({
    recovered,
    scheduleSync,
    state,
    stillCurrent,
  });
  return {
    failedCount: Math.max(0, missing.length - recoveredCount),
    missingCount: missing.length,
    recoveredCount,
  };
}
