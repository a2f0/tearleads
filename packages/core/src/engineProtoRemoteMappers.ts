import type {
  EngineSeedLocalContinuityInput,
  EngineSeedLocalContinuityResult,
  EngineSeedLocalSyncRefusalsInput,
  EngineSeedLocalSyncRefusalsResult,
  EngineSeedVerifyLocalInput,
  EngineSeedVerifyLocalResult,
} from "./engineMutationTypes";
import { decodeCanonicalBase64Bytes } from "./engineProtoOrgJournalMappers";
import { zeroizeBuffers } from "./engineProtoSyncMappers";
import { mapRemoteWorkflowKind, parseJsonRecord } from "./engineProtoSyncTypes";
import type { EngineRemoteWorkflowClaimResult } from "./engineWorkflowTypes";
import { ErrorCode } from "./generated/tearleads/core/v1/rpc_pb";
import type {
  SeedLocalContinuityResponse,
  SeedLocalSyncRefusalsResponse,
  SeedVerifyLocalResponse,
  TakeRemoteWorkflowResultResponse,
} from "./generated/tearleads/engine/v1/remote_pb";
import { assertWellFormedString, TearleadsCoreError } from "./rpc";

function encodeSeedAssets(
  assets: Readonly<Record<string, string>>,
): Record<string, Uint8Array> {
  const out: Record<string, Uint8Array> = {};
  for (const [path, b64] of Object.entries(assets)) {
    assertWellFormedString("assets key", path);
    out[path] =
      b64.length === 0
        ? new Uint8Array(0)
        : decodeCanonicalBase64Bytes(b64, `assets.${path}`);
  }
  return out;
}

function encodeOptionalBlobOverride(
  blobKeyBase64: string | undefined,
  blobNamespace: string | undefined,
  secrets: Uint8Array[],
) {
  if (blobKeyBase64 === undefined && blobNamespace === undefined) {
    return undefined;
  }
  if (blobKeyBase64 === undefined || blobNamespace === undefined) {
    throw new TearleadsCoreError(
      ErrorCode.INVALID_ARGUMENT,
      "'blobKeyBase64' and 'blobNamespace' must either both be provided or both be omitted",
    );
  }
  const blobKey = decodeCanonicalBase64Bytes(blobKeyBase64, "blobKeyBase64");
  secrets.push(blobKey);
  return { blobKey, blobNamespace };
}

function encodeCommonSeedFields(
  params: {
    readonly assets: Readonly<Record<string, string>>;
    readonly blobKeyBase64?: string;
    readonly blobNamespace?: string;
    readonly epoch1UserEncryptionSecretKeyBase64?: string | null;
    readonly identityTrustDomain?: string | null;
    readonly rootId: string;
    readonly signingPrivateKeyBase64: string;
    readonly writerUserId: string;
  },
  secrets: Uint8Array[],
) {
  const signingPrivateKey = decodeCanonicalBase64Bytes(
    params.signingPrivateKeyBase64,
    "signingPrivateKeyBase64",
  );
  secrets.push(signingPrivateKey);
  const epoch1Key =
    params.epoch1UserEncryptionSecretKeyBase64 !== undefined &&
    params.epoch1UserEncryptionSecretKeyBase64 !== null
      ? decodeCanonicalBase64Bytes(
          params.epoch1UserEncryptionSecretKeyBase64,
          "epoch1UserEncryptionSecretKeyBase64",
        )
      : undefined;
  if (epoch1Key) secrets.push(epoch1Key);
  const encryption = encodeOptionalBlobOverride(
    params.blobKeyBase64,
    params.blobNamespace,
    secrets,
  );
  return {
    assets: encodeSeedAssets(params.assets),
    ...(encryption !== undefined ? { encryption } : {}),
    ...(epoch1Key !== undefined
      ? { epoch1UserEncryptionSecretKey: epoch1Key }
      : {}),
    ...(params.identityTrustDomain !== undefined &&
    params.identityTrustDomain !== null
      ? { identityTrustDomain: params.identityTrustDomain }
      : {}),
    rootId: params.rootId,
    signingPrivateKey,
    writerUserId: params.writerUserId,
  };
}

export function buildSeedLocalContinuityRequest(
  params: EngineSeedLocalContinuityInput,
) {
  const secrets: Uint8Array[] = [];
  try {
    return {
      request: {
        ...encodeCommonSeedFields(params, secrets),
        applyMemberAdditions: params.applyMemberAdditions === true,
        organizationId: params.organizationId,
        ...(params.referenceDate !== undefined
          ? { referenceDate: params.referenceDate }
          : {}),
      },
      secrets,
    };
  } catch (error) {
    zeroizeBuffers(secrets);
    throw error;
  }
}

export function mapSeedLocalContinuityResponse(
  res: SeedLocalContinuityResponse,
): EngineSeedLocalContinuityResult {
  return {
    attachmentsWritten: Number(res.attachmentsWritten),
    contactsContainerId: res.contactsContainerId,
    datasetSha256: res.datasetSha256,
    documentsCreated: Number(res.documentsCreated),
    documentsSkippedExisting: Number(res.documentsSkippedExisting),
    documentsSkippedPurged: Number(res.documentsSkippedPurged),
    fileAdditionsApplied: Number(res.fileAdditionsApplied),
    foldersCreated: Number(res.foldersCreated),
    foldersExisting: Number(res.foldersExisting),
    foldersLeft: Number(res.foldersLeft),
    noteAdditionsApplied: Number(res.noteAdditionsApplied),
  };
}

export function buildSeedLocalSyncRefusalsRequest(
  params: EngineSeedLocalSyncRefusalsInput,
) {
  const secrets: Uint8Array[] = [];
  try {
    const signingPrivateKey = decodeCanonicalBase64Bytes(
      params.signingPrivateKeyBase64,
      "signingPrivateKeyBase64",
    );
    secrets.push(signingPrivateKey);
    return {
      request: {
        ...(params.includeLocalSyncNotice !== undefined
          ? { includeLocalSyncNotice: params.includeLocalSyncNotice }
          : {}),
        organizationId: params.organizationId,
        rootId: params.rootId,
        signingPrivateKey,
        ...(params.targetFolderId !== undefined
          ? { targetFolderId: params.targetFolderId }
          : {}),
      },
      secrets,
    };
  } catch (error) {
    zeroizeBuffers(secrets);
    throw error;
  }
}

export function mapSeedLocalSyncRefusalsResponse(
  res: SeedLocalSyncRefusalsResponse,
): EngineSeedLocalSyncRefusalsResult {
  const blocked = res.blockedContainerCreateIds;
  const docs = res.documentLocalIds;
  if (!blocked || !docs) {
    throw new Error(
      "EngineRemoteWorkflowService/SeedLocalSyncRefusals missing nested IDs",
    );
  }
  return {
    blockedContainerCreateIds: {
      foreignParent: blocked.foreignParent,
      pathTooDeep: blocked.pathTooDeep,
    },
    detachedOrganizationId: res.detachedOrganizationId,
    detachedPendingFolderMoveId: res.detachedPendingFolderMoveId,
    detachedRetainedFolderId: res.detachedRetainedFolderId,
    documentLocalIds: {
      activeOrphan: docs.activeOrphan,
      detachedOrphan: docs.detachedOrphan,
      incomingQuarantined: docs.incomingQuarantined,
      moveAccessDenied: docs.moveAccessDenied,
      moveDestinationDeleted: docs.moveDestinationDeleted,
      movePartiallyApplied: docs.movePartiallyApplied,
      rekeyExhausted: docs.rekeyExhausted,
      remotelyPurged: docs.remotelyPurged,
      requestTooLarge: docs.requestTooLarge,
      twoFactorRequired: docs.twoFactorRequired,
      writeAccessDenied: docs.writeAccessDenied,
    },
    fixtureCount: Number(res.fixtureCount),
    noticeId: res.noticeId ?? null,
  };
}

export function buildSeedVerifyLocalRequest(
  params: EngineSeedVerifyLocalInput,
) {
  const secrets: Uint8Array[] = [];
  try {
    return {
      request: {
        ...encodeCommonSeedFields(params, secrets),
        expectMemberAdditions: params.expectMemberAdditions === true,
        ...(params.verifyFoldersReferenceDate !== undefined
          ? { verifyFoldersReferenceDate: params.verifyFoldersReferenceDate }
          : {}),
      },
      secrets,
    };
  } catch (error) {
    zeroizeBuffers(secrets);
    throw error;
  }
}

export function mapSeedVerifyLocalResponse(
  res: SeedVerifyLocalResponse,
): EngineSeedVerifyLocalResult {
  return {
    attachmentsVerified: Number(res.attachmentsVerified),
    documentsVerified: Number(res.documentsVerified),
    foldersVerified: Number(res.foldersVerified),
    plaintextBytesVerified: Number(res.plaintextBytesVerified),
    verified: res.verified,
  };
}

export function mapTakeRemoteWorkflowResultResponse(
  res: TakeRemoteWorkflowResultResponse,
): EngineRemoteWorkflowClaimResult {
  const workflowId = Number(res.workflowId);
  if (!res.found) {
    return { found: false, workflowId };
  }
  if (
    res.kind === undefined ||
    res.operation === undefined ||
    res.dataJson === undefined
  ) {
    throw new Error(
      "EngineRemoteWorkflowService/TakeRemoteWorkflowResult missing payload fields",
    );
  }
  return {
    data: parseJsonRecord(res.dataJson, "takeRemoteWorkflowResult.data"),
    found: true,
    kind: mapRemoteWorkflowKind(res.kind),
    operation: res.operation,
    workflowId,
  };
}
