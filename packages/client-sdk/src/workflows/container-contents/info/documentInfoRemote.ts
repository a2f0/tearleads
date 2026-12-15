import type {
  BlobAttachmentSummary,
  ContainerKeyingPathResponse,
  DocumentEditAttributionResponse,
  DocumentEditAttributionSegmentResponse,
  DocumentWriterProjectionResponse,
  ListDocumentAttachmentsResponse,
} from "@tearleads/validators/response";
import {
  type DocumentBlameRange,
  type DocumentCharacterBlameSummary,
  type DocumentContributor,
  type DocumentFieldBlame,
  summarizeDocumentContributors,
} from "../../../data/documents/editAttribution";
import {
  reportAndRethrowKeyingVerificationError,
  type SecurityIncidentReporter,
} from "../../../data/shared/securityIncidents";
import type {
  DocumentInfo,
  DocumentInfoAttachment,
  DocumentInfoAuthorizingContainerPath,
  DocumentInfoLocalDetails,
  DocumentInfoRemoteAttachmentBinding,
  DocumentInfoRemoteDetails,
  DocumentInfoRemoteMode,
} from "./documentInfoTypes";

const DEFAULT_DOCUMENT_INFO_SYNC_DIAGNOSTICS = {
  peerPreemptionCount: 0,
  syncCategory: null,
  syncFailureAttemptedAt: null,
  syncFailureCode: null,
  syncFailureMessage: null,
  syncStatus: "synced" as const,
  voidUpdateCount: 0,
};

export interface RemoteDocumentInfoApi {
  getDocumentEditAttribution: (
    documentId: string,
    requestKey?: string,
  ) => Promise<DocumentEditAttributionResponse | null>;
  getDocumentWriterProjection: (
    documentId: string,
  ) => Promise<DocumentWriterProjectionResponse | null>;
  listDocumentAttachments: (
    documentId: string,
  ) => Promise<ListDocumentAttachmentsResponse | null>;
}

export interface DocumentInfoComputedBlame {
  readonly blameRanges: DocumentBlameRange[] | null;
  readonly characterBlame: DocumentCharacterBlameSummary | null;
  readonly fieldBlame: DocumentFieldBlame[] | null;
}

export function readRecordString(value: unknown, key: string): string | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  const nextValue = Reflect.get(value, key);
  return typeof nextValue === "string" && nextValue.length > 0
    ? nextValue
    : null;
}

function readRecordNumber(value: unknown, key: string): number | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  const nextValue = Reflect.get(value, key);
  return typeof nextValue === "number" && Number.isFinite(nextValue)
    ? nextValue
    : null;
}

function readRecordArrayLength(value: unknown, key: string): number | null {
  if (!value || typeof value !== "object") {
    return null;
  }

  const nextValue = Reflect.get(value, key);
  return Array.isArray(nextValue) ? nextValue.length : null;
}

export function createFallbackLocalDocumentInfo(localId: string): {
  attachments: DocumentInfoAttachment[];
  contentSnapshot: string | null;
  local: DocumentInfoLocalDetails;
} {
  return {
    attachments: [],
    contentSnapshot: null,
    local: {
      accessEpoch: null,
      accessStateHash: null,
      containerId: null,
      documentId: null,
      documentKind: null,
      hasContentKeyBundle: false,
      hasDocumentKekTargets: false,
      hasDocumentManifestBundle: false,
      icon: null,
      lastCommitLsn: null,
      localDocumentManifestHash: null,
      localId,
      ...DEFAULT_DOCUMENT_INFO_SYNC_DIAGNOSTICS,
      pendingAttachmentByteLength: 0,
      pendingAttachmentCount: 0,
      pendingUpdateCount: 0,
      title: null,
      updatedAt: null,
    },
  };
}

function shouldLoadRemoteDocumentInfo(input: {
  local: DocumentInfoLocalDetails;
  remoteInfoMode: DocumentInfoRemoteMode;
}): boolean {
  return input.remoteInfoMode !== "never" && Boolean(input.local.documentId);
}

function mapAttachmentBinding(
  binding: BlobAttachmentSummary,
): DocumentInfoRemoteAttachmentBinding {
  return {
    bindingId: binding.bindingId,
    blobId: binding.blobId,
    slotId: binding.slotId,
  };
}

function mapAuthorizingContainerPath(
  projection: ContainerKeyingPathResponse,
): DocumentInfoAuthorizingContainerPath {
  const leafBundle = projection.path.at(-1);
  const leafKek = projection.containerKeks.at(-1);

  return {
    containerId: projection.containerId,
    containerKeyEpoch: leafKek?.containerKeyEpoch ?? null,
    containerKeyEpochId: leafKek?.containerKeyEpochId ?? null,
    leafManifestHash: leafBundle?.manifestHash ?? null,
    organizationId: projection.organizationId,
    pathLength: projection.path.length,
  };
}

function getDocumentInfoRemoteDetails(input: {
  attachmentBindings: ReadonlyArray<BlobAttachmentSummary>;
  attribution: DocumentEditAttributionResponse | null;
  blameRanges: DocumentBlameRange[] | null;
  characterBlame: DocumentCharacterBlameSummary | null;
  contributors: DocumentContributor[];
  fieldBlame: DocumentFieldBlame[] | null;
  projection: DocumentWriterProjectionResponse;
}): DocumentInfoRemoteDetails {
  const {
    attachmentBindings,
    attribution,
    blameRanges,
    characterBlame,
    contributors,
    fieldBlame,
    projection,
  } = input;
  const manifestState = projection.documentManifest.state;
  const manifest = projection.documentManifest.manifest;

  return {
    activeAttachmentBindings: attachmentBindings.map(mapAttachmentBinding),
    attributionRevision: attribution?.attributionRevision ?? null,
    attributionStatus: attribution
      ? attribution.truncated
        ? "truncated"
        : "available"
      : "unavailable",
    attributionSegments: attribution?.segments ?? [],
    authorizingContainerPaths: projection.authorizingContainerPaths.map(
      mapAuthorizingContainerPath,
    ),
    blameRanges,
    characterBlame,
    fieldBlame,
    contentKeyEpoch: projection.contentKeyBundle.contentKeyEpoch,
    contentKeyTargetCount: projection.contentKeyBundle.targets.length,
    contentKeyTargetHash: projection.contentKeyBundle.targetHash,
    contributors,
    currentManifestHash: projection.documentManifest.manifestHash,
    documentContainerManifestHistoryCount:
      projection.documentContainerManifestHistory.length,
    documentKekTargetCount: projection.documentKekTargets.targets.length,
    documentKeyTargetHash: projection.documentKekTargets.documentKeyTargetHash,
    documentManifestContainerPathCount:
      projection.documentManifestContainerPaths.length,
    documentManifestHistoryCount: projection.documentManifestHistory.length,
    linkedContainerKeyEpochCount:
      projection.documentKekTargets.linkedContainerKeyEpochIds.length,
    linkedContainerManifestCount:
      projection.documentKekTargets.linkedContainerManifestHashes.length,
    linkSetManifestHash: projection.documentKekTargets.linkSetManifestHash,
    manifestEpoch: readRecordNumber(manifest, "epoch"),
    previousManifestHash: readRecordString(
      manifestState,
      "previousManifestHash",
    ),
    referencedPrincipalCount: readRecordArrayLength(
      manifest,
      "referencedPrincipalHeads",
    ),
  };
}

/**
 * Zero-Loro remote document info loader shared between the Rust-engine runtime
 * shell and the legacy SQLite `loadDocumentInfo` facade.
 */
export async function loadRemoteDocumentInfo(input: {
  readonly apiClient: RemoteDocumentInfoApi;
  readonly attachments: DocumentInfoAttachment[];
  readonly attributionRequestKey?: string | undefined;
  readonly computeBlame?:
    | ((
        segments: DocumentEditAttributionSegmentResponse[],
      ) => DocumentInfoComputedBlame | null)
    | undefined;
  readonly loadAttribution?:
    | ((documentId: string) => Promise<DocumentEditAttributionResponse | null>)
    | undefined;
  readonly local: DocumentInfoLocalDetails;
  readonly localId: string;
  readonly remoteInfoMode?: DocumentInfoRemoteMode | undefined;
  readonly reportSecurityIncident: SecurityIncidentReporter;
}): Promise<DocumentInfo> {
  const { attachments, local } = input;
  if (
    !shouldLoadRemoteDocumentInfo({
      local,
      remoteInfoMode: input.remoteInfoMode ?? "if-synced",
    }) ||
    !local.documentId
  ) {
    return { attachments, local, remoteInfo: null };
  }

  const documentId = local.documentId;
  const loadAttribution =
    input.loadAttribution ??
    ((id: string) =>
      input.attributionRequestKey === undefined
        ? input.apiClient.getDocumentEditAttribution(id)
        : input.apiClient.getDocumentEditAttribution(
            id,
            input.attributionRequestKey,
          ));
  const attributionPromise = loadAttribution(documentId).catch(
    async (error: unknown) => {
      await reportAndRethrowKeyingVerificationError(
        error,
        input.reportSecurityIncident,
        {
          objectId: documentId,
          objectKind: "document",
          operation: "document.info.attribution",
        },
      );
      return null;
    },
  );
  const [projection, attachmentBindings, attribution] = await Promise.all([
    input.apiClient.getDocumentWriterProjection(documentId),
    input.apiClient.listDocumentAttachments(documentId),
    attributionPromise,
  ]);

  if (!projection) {
    throw new Error(
      `Document info projection was unavailable for local document ${input.localId} with remote document ${documentId}.`,
    );
  }

  const attributionComplete = attribution && !attribution.truncated;
  const attributionSegments = attribution?.segments ?? [];
  const blame =
    attributionComplete && input.computeBlame
      ? input.computeBlame(attributionSegments)
      : null;

  return {
    attachments,
    local,
    remoteInfo: getDocumentInfoRemoteDetails({
      attachmentBindings: attachmentBindings ?? [],
      attribution,
      blameRanges: blame?.blameRanges ?? null,
      characterBlame: blame?.characterBlame ?? null,
      contributors: attributionComplete
        ? summarizeDocumentContributors(attributionSegments)
        : [],
      fieldBlame: blame?.fieldBlame ?? null,
      projection,
    }),
  };
}
