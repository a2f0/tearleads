/** Hydrate only bytes matching the current document's authenticated attachment intent. */

import { getDocumentAttachments } from "../../../../data/documents/documentContent";
import type { DocumentRecord } from "../../../../workflows/documents";
import type { PrincipalPolicyOperation } from "../../../../workflows/principals/principalPolicyService";
import { unwrapSecretKeysFromRuntimeCrypto } from "../../../../workflows/shared/runtimeInput";
import { runDocumentOrphanMaintenance } from "../orphanMaintenance";
import type { DocumentState, DocumentStoreState } from "../state";
import {
  type DocumentStoreSyncGeneration,
  isDocumentStoreSyncGenerationCurrent as isSyncGenerationCurrent,
} from "../sync/syncGeneration";
import { commitHydratedAttachment } from "./attachmentHydrationCommit";
import {
  type AttachmentThumbnailBytes,
  drawCommittedAttachmentThumbnails,
} from "./attachmentThumbnailDrawing";
import {
  hydrationBlobIdBySlotId,
  hydrationStorageKeyBySlotId,
  unavailableHeldCopySlotIds,
} from "./heldCopyChecks";

// A remote probe is evidence that bindings may have moved independently of
// content. Capture its sequence before I/O so a hint arriving during hydration
// survives for the trailing pass. Missing or changed local bytes always retry,
// including a held copy a check found missing or damaged.
const checkedSignals = new WeakMap<
  DocumentStoreState,
  { documentId: string; document: WeakRef<DocumentState>; sequence: number }
>();

export async function hydrateAttachmentBlobs(
  state: DocumentStoreState,
  currentDoc: DocumentState,
  currentRecord: DocumentRecord | null,
  policyOperation: PrincipalPolicyOperation,
  expectedGeneration?: DocumentStoreSyncGeneration,
) {
  // A view displaced by a relink stops downloading for a record that no
  // longer owns this document id, including a download already in flight.
  const generationIsCurrent = () =>
    !state.relinkedElsewhere &&
    (!expectedGeneration || isSyncGenerationCurrent(state, expectedGeneration));
  if (!generationIsCurrent()) return;

  const runtime = state.runtime;
  if (
    unwrapSecretKeysFromRuntimeCrypto(runtime.crypto) === null ||
    !runtime.auth.isAuthenticated ||
    !runtime.state.online ||
    !currentRecord?.documentId
  ) {
    return;
  }

  const attachments = getDocumentAttachments(currentDoc);
  if (attachments.length === 0) {
    return;
  }

  const signalSequence = state.remoteUpdateSignalSeq;
  if (
    bindingsAlreadyChecked(
      state,
      currentDoc,
      currentRecord.documentId,
      attachments,
      signalSequence,
    )
  )
    return;

  const expectedStorageKeys = { ...state.attachmentStorageKeyBySlotId };
  let bindingsChecked = false;
  const hydratedBlobs =
    await runtime.blobAttachments.hydrateDocumentAttachmentBlobs({
      onBindingsChecked: () => {
        bindingsChecked = true;
      },
      attachments,
      documentId: currentRecord.documentId,
      localBlobIdBySlotId: hydrationBlobIdBySlotId(state),
      localStorageKeyBySlotId: hydrationStorageKeyBySlotId(state, attachments),
      rejectedServedBindings: state.rejectedServedAttachmentBindings,
      resolveProjectionUserKey:
        expectedGeneration?.resolveProjectionUserKey ??
        state.resolveProjectionUserKey,
      stillCurrent: generationIsCurrent,
      warmReferencedPrincipalPolicies: runtime.principalPolicies.createWarmer({
        operation: policyOperation,
        preferLocalCurrent: true,
      }),
    });
  if (!generationIsCurrent()) return;
  if (!hydratedBlobs) {
    return;
  }

  const committedSources = await commitHydratedBlobs({
    currentDoc,
    expectedStorageKeys,
    generationIsCurrent,
    hydratedBlobs,
    state,
  });
  if (
    bindingsChecked &&
    generationIsCurrent() &&
    hydratedBlobs.every(
      (blob) =>
        state.attachmentBlobIdBySlotId[blob.attachment.slotId] ===
        blob.binding.blobId,
    )
  ) {
    checkedSignals.set(state, {
      documentId: currentRecord.documentId,
      document: new WeakRef(currentDoc),
      sequence: signalSequence,
    });
  }
  void runDocumentOrphanMaintenance(state);
  // Drawn once every copy is committed, so no render delays a commit, and
  // from the bytes in hand rather than read back from the store.
  if (committedSources.length > 0 && generationIsCurrent())
    await drawCommittedAttachmentThumbnails(state, committedSources);
}

type HydratedBlob = Parameters<
  typeof commitHydratedAttachment
>[0]["hydratedBlob"];

/** Commits each downloaded copy in turn; returns the ones it committed. */
async function commitHydratedBlobs(input: {
  readonly currentDoc: DocumentState;
  readonly expectedStorageKeys: Readonly<Record<string, string>>;
  readonly generationIsCurrent: () => boolean;
  readonly hydratedBlobs: ReadonlyArray<HydratedBlob>;
  readonly state: DocumentStoreState;
}): Promise<AttachmentThumbnailBytes[]> {
  const committedSources: AttachmentThumbnailBytes[] = [];
  for (const hydratedBlob of input.hydratedBlobs) {
    const committed = await commitHydratedAttachment({
      state: input.state,
      currentDoc: input.currentDoc,
      hydratedBlob,
      generationIsCurrent: input.generationIsCurrent,
      expectedStorageKey:
        input.expectedStorageKeys[hydratedBlob.attachment.slotId] ?? null,
    });
    if (committed)
      committedSources.push({
        bytes: hydratedBlob.bytes,
        mimeType: hydratedBlob.attachment.mimeType,
        storageKey: hydratedBlob.storageKey,
      });
  }
  return committedSources;
}

function bindingsAlreadyChecked(
  state: DocumentStoreState,
  currentDoc: DocumentState,
  documentId: string,
  attachments: ReturnType<typeof getDocumentAttachments>,
  signalSequence: number,
): boolean {
  const checked = checkedSignals.get(state);
  const needsBindingProbe =
    signalSequence >
    (checked?.documentId === documentId &&
    checked.document.deref() === currentDoc
      ? checked.sequence
      : 0);
  if (needsBindingProbe) return false;
  return holdsEveryAttachmentCopy(state, attachments);
}

/**
 * Whether the store holds bytes matching every attachment the document
 * names. An unavailable copy's row still names its storage key, but its bytes
 * are gone, so it counts like a slot with no bytes. A refused repair, or a
 * finding settled while the store reloaded, raises no further signal.
 */
function holdsEveryAttachmentCopy(
  state: DocumentStoreState,
  attachments: ReturnType<typeof getDocumentAttachments>,
): boolean {
  const unavailable = unavailableHeldCopySlotIds(state);
  return attachments.every(
    ({ contentSha256, slotId }) =>
      state.attachmentStorageKeyBySlotId[slotId] &&
      !unavailable.has(slotId) &&
      state.attachmentContentSha256BySlotId[slotId] === contentSha256,
  );
}

/**
 * Whether a loaded document still has an attachment to download or repair.
 * Hydration runs after a sync response, so such a document needs a pull even
 * when nothing else obliges one.
 */
export function awaitsAttachmentCopy(state: DocumentStoreState): boolean {
  return (
    state.doc !== null &&
    !holdsEveryAttachmentCopy(state, getDocumentAttachments(state.doc))
  );
}
