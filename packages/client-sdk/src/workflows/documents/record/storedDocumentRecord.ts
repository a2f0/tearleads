import { type encodeVersionVector, getTextValue } from "@tearleads/loro";
import { DEFAULT_DOCUMENT_ACCESS_EPOCH } from "../../../data/documents/documentConstants";
import { readStoredDocumentIcon } from "../../../data/documents/documentIcon";
import {
  type DocumentProjectorRegistry,
  readStoredDocumentState,
} from "../../../data/documents/documentKinds";
import type { StoredDocumentRecord } from "../../../data/persistence/documents/documentsPersistence";

type DocumentContentState = Parameters<typeof encodeVersionVector>[0];
type NullableDocumentRuntimeField =
  | "accessStateHash"
  | "lastCommitLsn"
  | "contentKeyBundle"
  | "documentKekTargets"
  | "documentManifestBundle";

// The avatar a save records: the projection's, or none when the document
// turned into a kind without avatars, so the row its old kind left is removed.
// Otherwise a kind without avatars records nothing, and its save writes no row.
function resolveStoredDocumentAvatarSlotId(
  documentState: ReturnType<typeof readStoredDocumentState>,
  currentRecord: StoredDocumentRecord | null,
  patch: Partial<StoredDocumentRecord>,
): string | null | undefined {
  if (documentState.avatarSlotId !== undefined)
    return documentState.avatarSlotId;
  const nextKind = patch.documentKind ?? documentState.documentKind;
  return currentRecord?.documentKind !== undefined &&
    currentRecord.documentKind !== nextKind
    ? null
    : undefined;
}

function resolveNullableDocumentRuntimeField(
  patch: Partial<StoredDocumentRecord>,
  key: NullableDocumentRuntimeField,
  currentValue: string | null | undefined,
  resetWhenUnpatched = false,
): string | null {
  if (Object.hasOwn(patch, key)) return patch[key] ?? null;
  return resetWhenUnpatched ? null : (currentValue ?? null);
}

function resolveStoredDocumentContainerId(input: {
  containerId?: string | null | undefined;
  currentRecord: StoredDocumentRecord | null;
  patch: Partial<StoredDocumentRecord>;
}): string | null {
  if (Object.hasOwn(input.patch, "containerId")) {
    return input.patch.containerId ?? null;
  }
  return input.currentRecord?.containerId ?? input.containerId ?? null;
}

function resolveStoredDocumentPullState(input: {
  currentRecord: StoredDocumentRecord | null;
  patch: Partial<StoredDocumentRecord>;
  securityContextChanged: boolean;
}): Pick<
  StoredDocumentRecord,
  "pullContinuation" | "pullContinuationRecoveryRequired"
> {
  if (Object.hasOwn(input.patch, "pullContinuation")) {
    return { pullContinuation: input.patch.pullContinuation ?? null };
  }
  if (input.securityContextChanged) return { pullContinuation: null };
  if (input.currentRecord?.pullContinuationRecoveryRequired) {
    return { pullContinuationRecoveryRequired: true };
  }
  return { pullContinuation: input.currentRecord?.pullContinuation ?? null };
}

function resolveStoredDocumentIcon(
  patch: Partial<StoredDocumentRecord>,
  currentDoc: DocumentContentState,
): string | null {
  return Object.hasOwn(patch, "icon")
    ? (patch.icon ?? null)
    : readStoredDocumentIcon(currentDoc);
}

export function buildStoredDocumentRecord(input: {
  containerId?: string | null | undefined;
  currentDoc: DocumentContentState;
  currentRecord: StoredDocumentRecord | null;
  documentProjectors: DocumentProjectorRegistry;
  localId: string;
  patch: Partial<StoredDocumentRecord>;
}) {
  const { currentDoc, currentRecord, documentProjectors, localId, patch } =
    input;
  const currentDocumentId = currentRecord?.documentId ?? null;
  const nextDocumentId = patch.documentId ?? currentDocumentId;
  const documentIdChanged = nextDocumentId !== currentDocumentId;
  const currentAccessEpoch =
    currentRecord?.accessEpoch ?? DEFAULT_DOCUMENT_ACCESS_EPOCH;
  const nextAccessEpoch = patch.accessEpoch ?? currentAccessEpoch;
  const securityContextChanged =
    documentIdChanged || nextAccessEpoch !== currentAccessEpoch;
  const documentState = readStoredDocumentState(currentDoc, documentProjectors);
  const record: StoredDocumentRecord = {
    id: currentRecord?.id ?? localId,
    avatarSlotId: resolveStoredDocumentAvatarSlotId(
      documentState,
      currentRecord,
      patch,
    ),
    accessEpoch: nextAccessEpoch,
    accessStateHash: resolveNullableDocumentRuntimeField(
      patch,
      "accessStateHash",
      currentRecord?.accessStateHash,
      securityContextChanged,
    ),
    containerId: resolveStoredDocumentContainerId({
      containerId: input.containerId,
      currentRecord,
      patch,
    }),
    contentKeyBundle: resolveNullableDocumentRuntimeField(
      patch,
      "contentKeyBundle",
      currentRecord?.contentKeyBundle,
      securityContextChanged,
    ),
    documentId: nextDocumentId,
    effectiveAccessLevel:
      patch.effectiveAccessLevel ?? currentRecord?.effectiveAccessLevel ?? null,
    documentKekTargets: resolveNullableDocumentRuntimeField(
      patch,
      "documentKekTargets",
      currentRecord?.documentKekTargets,
      securityContextChanged,
    ),
    documentKind: patch.documentKind ?? documentState.documentKind,
    icon: resolveStoredDocumentIcon(patch, currentDoc),
    documentManifestBundle: resolveNullableDocumentRuntimeField(
      patch,
      "documentManifestBundle",
      currentRecord?.documentManifestBundle,
      securityContextChanged,
    ),
    lastCommitLsn: resolveNullableDocumentRuntimeField(
      patch,
      "lastCommitLsn",
      currentRecord?.lastCommitLsn,
      documentIdChanged,
    ),
    snapshotEndVersion:
      patch.snapshotEndVersion ?? currentRecord?.snapshotEndVersion ?? "",
    pendingBaseVersion:
      patch.pendingBaseVersion !== undefined
        ? patch.pendingBaseVersion
        : (currentRecord?.pendingBaseVersion ?? null),
    recoveryGeneration:
      patch.recoveryGeneration ?? currentRecord?.recoveryGeneration ?? 0,
    ...resolveStoredDocumentPullState({
      currentRecord,
      patch,
      securityContextChanged,
    }),
    text: patch.text ?? getTextValue(currentDoc),
    title: patch.title ?? documentState.title,
  };
  return { documentState, record };
}
