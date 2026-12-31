import { create, toBinary } from "@bufbuild/protobuf";
import type { EngineRemoteAuthorInput } from "../engine/engineRemoteWorkflowTypes";
import type {
  EngineClearRemoteSyncStateInput,
  EngineClearRemoteSyncStateResult,
} from "../engine/engineWorkflowTypes";
import { assertBoundedSyncHttpBody } from "../engine-wasm/engineWasmState";
import type {
  EngineWasmLoroWindowPolicy,
  EngineWasmRefreshRootLaneOptions,
  EngineWasmSyncConfig,
  EngineWasmSyncCredentialsInput,
  EngineWasmSyncHttpResponse,
  EngineWasmSyncLoroLifetimeConfig,
  EngineWasmSyncSessionInput,
  EngineWasmSyncStatus,
} from "../engine-wasm/engineWasmSyncTypes";
import { ErrorCode } from "../generated/tearleads/core/v1/rpc_pb";
import {
  type ClearRemoteSyncStateResponse,
  LoroWindowPolicy,
  SyncInstallCredentialsRequestSchema,
} from "../generated/tearleads/engine/v1/sync_pb";
import type { SyncStatus } from "../generated/tearleads/engine/v1/sync_types_pb";
import { assertWellFormedString, TearleadsCoreError } from "../rpc";
import { toOptionalUint32 } from "./engineProtoBackupMethods";
import { toRequiredBigInt } from "./engineProtoDocumentShared";
import { decodeCanonicalBase64Bytes } from "./engineProtoOrgJournalMappers";
import { mapProtoSyncStatus } from "./engineProtoSyncTypes";

export function zeroizeBuffers(buffers: ReadonlyArray<Uint8Array>): void {
  for (const buf of buffers) {
    buf.fill(0);
  }
}

export function toRequiredUint32(value: number, field: string): number {
  const parsed = toOptionalUint32(value, field);
  if (parsed === undefined) {
    throw new TearleadsCoreError(
      ErrorCode.INVALID_ARGUMENT,
      `'${field}' is required`,
    );
  }
  return parsed;
}

export function requireProtoSyncStatus(
  status: SyncStatus | undefined,
  method: string,
  service = "EngineSyncService",
): EngineWasmSyncStatus {
  if (!status) {
    throw new Error(`${service}/${method} missing status`);
  }
  return mapProtoSyncStatus(status);
}

function encodeBase64BytesMap(
  entries: Readonly<Record<string, string>> | undefined,
  field: string,
  secrets: Uint8Array[] | null,
): Record<string, Uint8Array> {
  if (!entries) return {};
  const out: Record<string, Uint8Array> = {};
  for (const [key, raw] of Object.entries(entries)) {
    assertWellFormedString(`${field} key`, key);
    const decoded = decodeCanonicalBase64Bytes(raw, `${field}.${key}`);
    secrets?.push(decoded);
    out[key] = decoded;
  }
  return out;
}

function encodeCallerUnwrapKeys(
  callerKeys: EngineWasmSyncCredentialsInput["callerKeys"],
  secrets: Uint8Array[],
) {
  if (!callerKeys) return undefined;
  return {
    groupSecretKeysByEpochId: encodeBase64BytesMap(
      callerKeys.groupSecretKeysByEpochId,
      "callerKeys.groupSecretKeysByEpochId",
      secrets,
    ),
    ...(callerKeys.rootSigningKeyFingerprint !== undefined
      ? { rootSigningKeyFingerprint: callerKeys.rootSigningKeyFingerprint }
      : {}),
    useOpenRootIdentity: callerKeys.useOpenRootIdentity === true,
    userSecretKeysByFingerprint: encodeBase64BytesMap(
      callerKeys.userSecretKeysByFingerprint,
      "callerKeys.userSecretKeysByFingerprint",
      secrets,
    ),
  };
}

function isEnrolledDeviceAuthor(
  author: EngineRemoteAuthorInput,
): author is Extract<
  EngineRemoteAuthorInput,
  { readonly useEnrolledDeviceSigner: true }
> {
  return (
    "useEnrolledDeviceSigner" in author &&
    author.useEnrolledDeviceSigner === true
  );
}

function isOpenRootAuthor(
  author: EngineRemoteAuthorInput,
): author is Extract<
  EngineRemoteAuthorInput,
  { readonly useOpenRootIdentity: true }
> {
  return "useOpenRootIdentity" in author && author.useOpenRootIdentity === true;
}

export function encodeAuthorCredentials(
  author: EngineRemoteAuthorInput,
  secrets: Uint8Array[],
) {
  if (isEnrolledDeviceAuthor(author)) {
    return {
      organizationId: author.organizationId,
      ...(author.signerDeviceId !== undefined
        ? { signerDeviceId: author.signerDeviceId }
        : {}),
      signerUserId: author.signerUserId,
      useEnrolledDeviceSigner: true,
      useOpenRootIdentity: false,
    };
  }
  if (isOpenRootAuthor(author)) {
    return {
      organizationId: author.organizationId,
      rootSigningKeyFingerprint: author.rootSigningKeyFingerprint,
      signerDeviceId: author.signerDeviceId,
      signerUserId: author.signerUserId,
      useEnrolledDeviceSigner: false,
      useOpenRootIdentity: true,
    };
  }
  const signerPublicKey = decodeCanonicalBase64Bytes(
    author.signerPublicKeyBase64,
    "author.signerPublicKeyBase64",
  );
  const signerSecretKey = decodeCanonicalBase64Bytes(
    author.signerSecretKeyBase64,
    "author.signerSecretKeyBase64",
  );
  secrets.push(signerSecretKey);
  return {
    organizationId: author.organizationId,
    signerDeviceId: author.signerDeviceId,
    signerPublicKey,
    signerSecretKey,
    signerUserId: author.signerUserId,
    useEnrolledDeviceSigner: false,
    useOpenRootIdentity: false,
  };
}

function mapLoroWindowPolicy(
  policy: EngineWasmLoroWindowPolicy,
): LoroWindowPolicy {
  switch (policy) {
    case "disabled":
      return LoroWindowPolicy.DISABLED;
    case "isolateOnly":
      return LoroWindowPolicy.ISOLATE_ONLY;
    case "countVisibleDeaths":
      return LoroWindowPolicy.COUNT_VISIBLE_DEATHS;
  }
}

function buildSyncLoroLifetimeConfig(cfg: EngineWasmSyncLoroLifetimeConfig) {
  return {
    confirmedVisibleLifetimes: cfg.confirmedVisibleLifetimes
      ? [...cfg.confirmedVisibleLifetimes]
      : [],
    ...(cfg.lifetimeId !== undefined ? { lifetimeId: cfg.lifetimeId } : {}),
    policy: mapLoroWindowPolicy(cfg.policy),
  };
}

export function buildSyncInitRequest(config: EngineWasmSyncConfig) {
  return {
    apiOrigin: config.apiOrigin,
    ...(config.appKind !== undefined ? { appKind: config.appKind } : {}),
    deviceId: config.deviceId,
    ...(config.loroLifetime !== undefined
      ? { loroLifetime: buildSyncLoroLifetimeConfig(config.loroLifetime) }
      : {}),
    ...(config.transparencyTrustManifestJson !== undefined
      ? {
          transparencyTrustManifestJson: config.transparencyTrustManifestJson,
        }
      : {}),
    userId: config.userId,
  };
}

export function attachRetainedLoroVisibleLifetimes(
  status: EngineWasmSyncStatus,
  config: EngineWasmSyncConfig,
  retained: ReadonlyArray<string>,
): EngineWasmSyncStatus {
  if (config.loroLifetime?.policy !== "countVisibleDeaths") {
    return status;
  }
  return {
    ...status,
    retainedLoroVisibleLifetimes: [...retained],
  };
}

export function buildSyncSetSessionRequest(
  session: EngineWasmSyncSessionInput,
) {
  return {
    issuedAtMs: toRequiredBigInt(session.issuedAtMs, "issuedAtMs", true),
    ...(session.loginWsTicket !== undefined
      ? {
          loginWsTicket: {
            issuedAtMs: toRequiredBigInt(
              session.loginWsTicket.issuedAtMs,
              "loginWsTicket.issuedAtMs",
              true,
            ),
            ticket: session.loginWsTicket.ticket,
          },
        }
      : {}),
    token: session.token,
    userId: session.userId,
  };
}

function encodeUserTargets(
  targets: EngineWasmSyncCredentialsInput["userTargets"],
) {
  return (targets ?? []).map((t) => ({
    keyFingerprint: t.keyFingerprint,
    publicKey: decodeCanonicalBase64Bytes(
      t.publicKeyBase64,
      "userTargets.publicKeyBase64",
    ),
    userDeviceStateHash: t.userDeviceStateHash,
    userId: t.userId,
    userKeyEpoch: toRequiredUint32(t.userKeyEpoch, "userTargets.userKeyEpoch"),
  }));
}

function encodeGroupPolicy(
  g: NonNullable<EngineWasmSyncCredentialsInput["groupPolicies"]>[number],
) {
  return {
    encapsulationPublicKey: decodeCanonicalBase64Bytes(
      g.encapsulationPublicKeyBase64,
      "groupPolicies.encapsulationPublicKeyBase64",
    ),
    historicalHeads: (g.historicalHeads ?? []).map((h) => ({
      keyEpoch: toRequiredBigInt(h.keyEpoch, "historicalHeads.keyEpoch", true),
      keyFingerprint: h.keyFingerprint,
      memberUserIds: [...h.memberUserIds],
      stateHash: h.stateHash,
      version: toRequiredBigInt(h.version, "historicalHeads.version", true),
    })),
    keyEpoch: toRequiredBigInt(g.keyEpoch, "groupPolicies.keyEpoch", true),
    keyFingerprint: g.keyFingerprint,
    memberUserIds: [...g.memberUserIds],
    principalId: g.principalId,
    stateHash: g.stateHash,
    version: toRequiredBigInt(g.version, "groupPolicies.version", true),
  };
}

function encodeGroupPolicies(
  policies: EngineWasmSyncCredentialsInput["groupPolicies"],
) {
  return (policies ?? []).map(encodeGroupPolicy);
}

function encodeSignerPublicKeys(
  signers: EngineWasmSyncCredentialsInput["signerPublicKeys"],
) {
  return (signers ?? []).map((s) => ({
    deviceId: s.deviceId,
    keyFingerprint: s.keyFingerprint,
    publicKey: decodeCanonicalBase64Bytes(
      s.publicKeyBase64,
      "signerPublicKeys.publicKeyBase64",
    ),
    userId: s.userId,
  }));
}

function encodeCredentialBundleFields(
  credentials: Pick<
    EngineWasmSyncCredentialsInput,
    | "author"
    | "callerKeys"
    | "userTargets"
    | "groupPolicies"
    | "signerPublicKeys"
    | "knownKeks"
  >,
  secrets: Uint8Array[],
) {
  const author = encodeAuthorCredentials(credentials.author, secrets);
  const callerKeys = encodeCallerUnwrapKeys(credentials.callerKeys, secrets);
  const knownKeks = encodeBase64BytesMap(
    credentials.knownKeks,
    "knownKeks",
    secrets,
  );
  return {
    author,
    ...(callerKeys !== undefined ? { callerKeys } : {}),
    groupPolicies: encodeGroupPolicies(credentials.groupPolicies),
    knownKeks,
    signerPublicKeys: encodeSignerPublicKeys(credentials.signerPublicKeys),
    userTargets: encodeUserTargets(credentials.userTargets),
  };
}

export function buildSyncInstallCredentialsRequest(
  credentials: EngineWasmSyncCredentialsInput,
  runtimePeerSeed: string,
) {
  const secrets: Uint8Array[] = [];
  try {
    return {
      request: {
        ...encodeCredentialBundleFields(credentials, secrets),
        onlyIfMissing: credentials.onlyIfMissing === true,
        runtimePeerSeed: credentials.runtimePeerSeed ?? runtimePeerSeed,
      },
      secrets,
    };
  } catch (error) {
    zeroizeBuffers(secrets);
    throw error;
  }
}

/**
 * Serializes sync credentials into a binary `SyncInstallCredentialsRequest`
 * protobuf payload suitable for headless native background sync (`cold_start`),
 * zeroizing temporary decoded secret buffers before returning.
 */
export function encodeSyncInstallCredentialsRequestProto(
  credentials: EngineWasmSyncCredentialsInput,
  runtimePeerSeed: string,
): Uint8Array {
  const { request, secrets } = buildSyncInstallCredentialsRequest(
    credentials,
    runtimePeerSeed,
  );
  try {
    return toBinary(
      SyncInstallCredentialsRequestSchema,
      create(SyncInstallCredentialsRequestSchema, request),
    );
  } finally {
    zeroizeBuffers(secrets);
  }
}

export function buildSyncRefreshRootLaneRequest(
  options?: EngineWasmRefreshRootLaneOptions,
) {
  return {
    clearPrincipalPolicyCaches: options?.clearPrincipalPolicyCaches === true,
    confirmRootChildListing: options?.confirmRootChildListing === true,
    includeActiveRootChildLane: options?.includeActiveRootChildLane === true,
    ...(options?.organizationId !== undefined
      ? { organizationId: options.organizationId }
      : {}),
  };
}

export function buildSyncDeliverHttpResponseRequest(
  requestId: number,
  response: EngineWasmSyncHttpResponse,
) {
  assertBoundedSyncHttpBody(response.body);
  return {
    body: response.body,
    headers: response.headers.map((h) => {
      assertWellFormedString("headers.name", h.name);
      assertWellFormedString("headers.value", h.value);
      return { name: h.name, value: h.value };
    }),
    requestId: toRequiredBigInt(requestId, "requestId", true),
    status: toRequiredUint32(response.status, "status"),
  };
}

export function buildSyncDeliverHttpErrorRequest(
  requestId: number,
  message: string,
  responseRejected = false,
) {
  return {
    message,
    requestId: toRequiredBigInt(requestId, "requestId", true),
    responseRejected,
  };
}

export function buildClearRemoteSyncStateRequest(
  params: EngineClearRemoteSyncStateInput,
) {
  return {
    ...(params.nowIso !== undefined ? { nowIso: params.nowIso } : {}),
    organizationId: params.organizationId,
    ...(params.replacement !== undefined
      ? {
          replacement: {
            ...(params.replacement.identityTrustDomain !== undefined
              ? { identityTrustDomain: params.replacement.identityTrustDomain }
              : {}),
            organizationId: params.replacement.organizationId,
            rootContainerId: params.replacement.rootContainerId,
            userId: params.replacement.userId,
          },
        }
      : {}),
  };
}

export function mapClearRemoteSyncStateResponse(
  res: ClearRemoteSyncStateResponse,
): EngineClearRemoteSyncStateResult {
  return {
    clearedContainerCreateIntentCount: Number(
      res.clearedContainerCreateIntentCount,
    ),
    clearedContainerMoveIntentCount: Number(
      res.clearedContainerMoveIntentCount,
    ),
    clearedDocumentMoveIntentCount: Number(res.clearedDocumentMoveIntentCount),
    clearedPrincipalPolicyCount: Number(res.clearedPrincipalPolicyCount),
    clearedSyncCursorCount: Number(res.clearedSyncCursorCount),
    queuedAttachmentUploadCount: Number(res.queuedAttachmentUploadCount),
    queuedContainerCreateCount: Number(res.queuedContainerCreateCount),
    queuedDocumentUpdateCount: Number(res.queuedDocumentUpdateCount),
    resetContainerCount: Number(res.resetContainerCount),
    resetDocumentCount: Number(res.resetDocumentCount),
  };
}
