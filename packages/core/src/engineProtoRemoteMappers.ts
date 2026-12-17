import type { DescMessage, MessageInitShape } from "@bufbuild/protobuf";
import type {
  EngineSeedLocalContinuityInput,
  EngineSeedLocalContinuityResult,
  EngineSeedLocalSyncRefusalsInput,
  EngineSeedLocalSyncRefusalsResult,
  EngineSeedVerifyLocalInput,
  EngineSeedVerifyLocalResult,
} from "./engineMutationTypes";
import { toOptionalUint32 } from "./engineProtoBackupMethods";
import { decodeCanonicalBase64Bytes } from "./engineProtoOrgJournalMappers";
import { zeroizeBuffers } from "./engineProtoSyncMappers";
import { mapRemoteWorkflowKind, parseJsonRecord } from "./engineProtoSyncTypes";
import type { EngineRemoteRootAdminInput } from "./engineRemoteWorkflowTypes";
import type { EngineRemoteWorkflowClaimResult } from "./engineWorkflowTypes";
import { ErrorCode } from "./generated/tearleads/core/v1/rpc_pb";
import {
  RootAdminOperation,
  RootJobRunStatusFilter,
  type SeedLocalContinuityResponse,
  type SeedLocalSyncRefusalsResponse,
  type SeedVerifyLocalResponse,
  type TakeRemoteWorkflowResultResponse,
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

export function encodeRequiredEnum<T>(
  value: string,
  map: ReadonlyMap<string, T>,
  label: string,
): T {
  const mapped = map.get(value);
  if (mapped === undefined) {
    throw new TearleadsCoreError(
      ErrorCode.INVALID_ARGUMENT,
      `unknown ${label} '${String(value)}'`,
    );
  }
  return mapped;
}

export function encodeOptionalEnum<T>(
  value: string | undefined,
  map: ReadonlyMap<string, T>,
  unspecified: T,
  label: string,
): T {
  if (value === undefined) return unspecified;
  return encodeRequiredEnum(value, map, label);
}

export function copyOptStringFields<K extends string>(
  req: { [P in K]?: string | undefined },
  input: { readonly [P in K]?: string | null | undefined },
  keys: ReadonlyArray<K>,
): void {
  for (const key of keys) {
    const val = input[key];
    if (val != null) {
      req[key] = val;
    }
  }
}

export type ProtoInit<T extends DescMessage> = Exclude<
  MessageInitShape<T>,
  { readonly $typeName: string }
>;

export type RemoteWorkflowHandlers<
  TReq,
  TIn extends { readonly operation: string },
> = {
  readonly [K in TIn["operation"]]: (
    req: TReq,
    input: Extract<TIn, { readonly operation: K }>,
    secrets: Uint8Array[],
  ) => void;
};

function camelToScreamingSnake(name: string): string {
  return name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();
}

export function createRemoteWorkflowBuilder<
  TOp extends number,
  TReq extends {
    claimToken?: string | undefined;
    nowIso?: string | undefined;
    operation?: TOp | undefined;
  },
  TIn extends {
    readonly claimToken?: string | undefined;
    readonly nowIso?: string | undefined;
    readonly operation: string;
  },
>(
  enumObj: Readonly<Record<string, TOp | string>>,
  opLabel: string,
  createInit: (base: {
    claimToken?: string;
    nowIso?: string;
    operation: TOp;
  }) => TReq,
  handlers: RemoteWorkflowHandlers<TReq, TIn>,
): (input: TIn) => { readonly request: TReq; readonly secrets: Uint8Array[] } {
  const opEnums = new Map<string, TOp>();
  const opHandlers = new Map<
    string,
    (req: TReq, input: TIn, secrets: Uint8Array[]) => void
  >();
  for (const op of Object.keys(handlers) as Array<TIn["operation"]>) {
    const member = enumObj[camelToScreamingSnake(op)];
    if (typeof member !== "number" || member === 0) {
      throw new Error(`Missing protobuf enum member for ${opLabel} '${op}'`);
    }
    opEnums.set(op, member);
    const fn = handlers[op];
    opHandlers.set(op, (req, input, secrets) => {
      fn(
        req,
        input as Extract<TIn, { readonly operation: typeof op }>,
        secrets,
      );
    });
  }
  return (input: TIn) => {
    const enumValue = opEnums.get(input.operation);
    const apply = opHandlers.get(input.operation);
    if (enumValue === undefined || apply === undefined) {
      throw new TearleadsCoreError(
        ErrorCode.INVALID_ARGUMENT,
        `unknown ${opLabel} '${String(input.operation)}'`,
      );
    }
    const secrets: Uint8Array[] = [];
    try {
      const request = createInit({
        ...(input.claimToken != null ? { claimToken: input.claimToken } : {}),
        ...(input.nowIso != null ? { nowIso: input.nowIso } : {}),
        operation: enumValue,
      });
      apply(request, input, secrets);
      return { request, secrets };
    } catch (err: unknown) {
      zeroizeBuffers(secrets);
      throw err;
    }
  };
}

const ROOT_ADMIN_OPERATION_MAP: ReadonlyMap<string, RootAdminOperation> =
  new Map([
    ["listIdentities", RootAdminOperation.LIST_IDENTITIES],
    ["getIdentity", RootAdminOperation.GET_IDENTITY],
    [
      "listIdentityOrganizations",
      RootAdminOperation.LIST_IDENTITY_ORGANIZATIONS,
    ],
    ["listOrganizations", RootAdminOperation.LIST_ORGANIZATIONS],
    ["getOrganization", RootAdminOperation.GET_ORGANIZATION],
    [
      "listOrganizationIdentities",
      RootAdminOperation.LIST_ORGANIZATION_IDENTITIES,
    ],
    [
      "getOrganizationDataUsage",
      RootAdminOperation.GET_ORGANIZATION_DATA_USAGE,
    ],
    ["listDataUsageReport", RootAdminOperation.LIST_DATA_USAGE_REPORT],
    [
      "listPendingBlobDeletions",
      RootAdminOperation.LIST_PENDING_BLOB_DELETIONS,
    ],
    ["getOpsHealthReport", RootAdminOperation.GET_OPS_HEALTH_REPORT],
    ["listJobs", RootAdminOperation.LIST_JOBS],
    ["listJobRuns", RootAdminOperation.LIST_JOB_RUNS],
    ["getJobRun", RootAdminOperation.GET_JOB_RUN],
    ["listAuditEvents", RootAdminOperation.LIST_AUDIT_EVENTS],
    ["suspendIdentity", RootAdminOperation.SUSPEND_IDENTITY],
    ["liftIdentitySuspension", RootAdminOperation.LIFT_IDENTITY_SUSPENSION],
  ]);

const ROOT_JOB_RUN_STATUS_MAP: ReadonlyMap<string, RootJobRunStatusFilter> =
  new Map([
    ["running", RootJobRunStatusFilter.RUNNING],
    ["succeeded", RootJobRunStatusFilter.SUCCEEDED],
    ["failed", RootJobRunStatusFilter.FAILED],
  ]);

export function buildCommonRootQueryFields(input: {
  readonly claimToken?: string | undefined;
  readonly cursor?: string | undefined;
  readonly limit?: number | undefined;
  readonly nowIso?: string | undefined;
  readonly organizationId?: string | undefined;
}) {
  return {
    ...(input.claimToken !== undefined ? { claimToken: input.claimToken } : {}),
    ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
    ...(input.limit !== undefined
      ? { limit: toOptionalUint32(input.limit, "limit") }
      : {}),
    ...(input.nowIso !== undefined ? { nowIso: input.nowIso } : {}),
    ...(input.organizationId !== undefined
      ? { organizationId: input.organizationId }
      : {}),
  };
}

export function buildRemoteRootAdminRequest(input: EngineRemoteRootAdminInput) {
  return {
    ...buildCommonRootQueryFields(input),
    ...(input.fingerprint !== undefined
      ? { fingerprint: input.fingerprint }
      : {}),
    isRoot: input.isRoot,
    ...(input.jobId !== undefined ? { jobId: input.jobId } : {}),
    operation: encodeRequiredEnum(
      input.operation,
      ROOT_ADMIN_OPERATION_MAP,
      "remoteRootAdmin operation",
    ),
    ...(input.rootOnly !== undefined ? { rootOnly: input.rootOnly } : {}),
    ...(input.runId !== undefined ? { runId: input.runId } : {}),
    ...(input.search !== undefined ? { search: input.search } : {}),
    status: encodeOptionalEnum(
      input.status,
      ROOT_JOB_RUN_STATUS_MAP,
      RootJobRunStatusFilter.UNSPECIFIED,
      "root job run status",
    ),
    ...(input.subjectId !== undefined ? { subjectId: input.subjectId } : {}),
    ...(input.userId !== undefined ? { userId: input.userId } : {}),
  };
}
