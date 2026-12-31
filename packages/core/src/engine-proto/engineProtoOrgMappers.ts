import type {
  EngineDeviceEnrollmentSummary,
  EngineDisplayDeviceIdentity,
  EngineDisplayUserIdentity,
  EngineListLocalIntentsOptions,
  EngineLocalIntentSummary,
  EngineLocalSyncNoticeSummary,
  EngineOrgDataUsageSummary,
  EngineOrgDirectoryUserSummary,
  EngineOrgReadModelResult,
  EngineOrgStateSummary,
  EngineOrgSyncPausesResult,
  EngineRecordSecurityIncidentInput,
  EngineResolveDisplayIdentitiesInput,
  EngineResolveDisplayIdentitiesResult,
  EngineSecurityIncidentSummary,
} from "../engine/engineCommandTypes";
import {
  isEngineLocalIntentLane,
  isEngineLocalIntentStatus,
} from "../engine/engineLocalIntents";
import type {
  EngineIdentityAccountBindingResult,
  EngineLocalOrganizationSummary,
  EngineOrganizationRootInput,
  EngineOrganizationRootResult,
  EngineSetIdentityAccountBindingInput,
} from "../engine/engineQueryTypes";
import { ErrorCode } from "../generated/tearleads/core/v1/rpc_pb";
import type {
  DisplayDeviceIdentity,
  DisplayUserIdentity,
  ResolveDisplayIdentitiesResponse,
} from "../generated/tearleads/engine/v1/org_display_identities_pb";
import {
  type DeviceEnrollmentSummary,
  type GetOrganizationRootResponse,
  type GetOrgReadModelResponse,
  IdentityPinProvenance,
  type ListLocalOrganizationsResponse,
  type ListOrgSyncPausesResponse,
  type LocalIntentSummary,
  type LocalSyncNoticeSummary,
  type OrgDataUsageSummary,
  type OrgDirectoryUserSummary,
  type OrgReadModel,
  type OrgStateSummary,
  type SecurityIncidentSummary,
  type SetIdentityAccountBindingResponse,
} from "../generated/tearleads/engine/v1/org_pb";
import { TearleadsCoreError } from "../rpc";
import { toOptionalBigInt, toOptionalUint32 } from "./engineProtoBackupMethods";
import { encodeWellFormedStringMap } from "./engineProtoDocumentShared";
import {
  decodeCanonicalBase64Bytes,
  decodeUsageCategory,
} from "./engineProtoOrgJournalMappers";

function optNum(value: bigint | undefined): number | null {
  return value !== undefined ? Number(value) : null;
}

function encodePinProvenance(
  provenance?: "observed" | "link" | "self",
): IdentityPinProvenance {
  if (provenance === undefined || provenance === "self") {
    return IdentityPinProvenance.SELF;
  }
  if (provenance === "observed") return IdentityPinProvenance.OBSERVED;
  if (provenance === "link") return IdentityPinProvenance.LINK;
  throw new TearleadsCoreError(
    ErrorCode.INVALID_ARGUMENT,
    `unsupported identity pin provenance '${String(provenance)}'`,
  );
}

function decodePinProvenance(
  provenance: IdentityPinProvenance,
): "observed" | "link" | "self" {
  switch (provenance) {
    case IdentityPinProvenance.OBSERVED:
      return "observed";
    case IdentityPinProvenance.LINK:
      return "link";
    case IdentityPinProvenance.SELF:
      return "self";
    default:
      throw new Error(`Invalid identity pin provenance: ${String(provenance)}`);
  }
}

export function buildSetIdentityAccountBindingRequest(
  input: EngineSetIdentityAccountBindingInput,
) {
  return {
    encapsulationPublicKey: decodeCanonicalBase64Bytes(
      input.encapsulationPublicKeyBase64,
      "encapsulationPublicKeyBase64",
    ),
    ...(input.firstSeenAt !== undefined
      ? { firstSeenAt: input.firstSeenAt }
      : {}),
    identityTrustDomain: input.identityTrustDomain,
    provenance: encodePinProvenance(input.provenance),
    signingPublicKey: decodeCanonicalBase64Bytes(
      input.signingPublicKeyBase64,
      "signingPublicKeyBase64",
    ),
    userId: input.userId,
  };
}

export function mapIdentityAccountBindingResponse(
  res: SetIdentityAccountBindingResponse,
): EngineIdentityAccountBindingResult {
  return {
    bundleFingerprint: res.bundleFingerprint,
    encapsulationKeyFingerprint: res.encapsulationKeyFingerprint,
    firstSeenAt: res.firstSeenAt,
    identityTrustDomain: res.identityTrustDomain,
    provenance: decodePinProvenance(res.provenance),
    signingKeyFingerprint: res.signingKeyFingerprint,
    userId: res.userId,
  };
}

export function mapLocalOrganizationsResponse(
  res: ListLocalOrganizationsResponse,
): ReadonlyArray<EngineLocalOrganizationSummary> {
  return res.organizations.map((o) => ({
    name: o.name ?? null,
    organizationId: o.organizationId,
    rootContainerId: o.rootContainerId ?? null,
  }));
}

function mapOrgDataUsage(u: OrgDataUsageSummary): EngineOrgDataUsageSummary {
  return {
    blobByteLength: Number(u.blobByteLength),
    blobCount: Number(u.blobCount),
    categoryBreakdown: u.categoryBreakdown.map((b) => ({
      byteLength: Number(b.byteLength),
      category: decodeUsageCategory(b.category),
      documentCount: Number(b.documentCount),
      updateCount: Number(b.updateCount),
    })),
    documentByteLength: Number(u.documentByteLength),
    documentCount: Number(u.documentCount),
    documentUpdateCount: Number(u.documentUpdateCount),
    projectionVersion: Number(u.projectionVersion),
    refreshedAt: u.refreshedAt,
    totalByteLength: Number(u.totalByteLength),
  };
}

function mapOrgDirectoryUser(
  u: OrgDirectoryUserSummary,
): EngineOrgDirectoryUserSummary {
  return {
    createdAt: u.createdAt,
    disabledAt: u.disabledAt ?? null,
    disabledByUserId: u.disabledByUserId ?? null,
    displayName: u.displayName ?? null,
    encapsulationKeyFingerprint: u.encapsulationKeyFingerprint ?? null,
    isPersonalOrganizationOwner: u.isPersonalOrganizationOwner,
    joinedAt: u.joinedAt ?? null,
    leaveRequest: u.leaveRequest ?? null,
    profileDocumentId: u.profileDocumentId ?? null,
    signingKeyFingerprint: u.signingKeyFingerprint ?? null,
    status: u.status,
    twoFactorRequired: u.twoFactorRequired,
    updatedAt: u.updatedAt,
    userId: u.userId,
  };
}

export function buildResolveDisplayIdentitiesRequest(
  input: EngineResolveDisplayIdentitiesInput,
) {
  return {
    deviceIds: [...(input.deviceIds ?? [])],
    ...(input.identityTrustDomain
      ? { identityTrustDomain: input.identityTrustDomain }
      : {}),
    ...(input.organizationId ? { organizationId: input.organizationId } : {}),
    ...(input.requesterUserId
      ? { requesterUserId: input.requesterUserId }
      : {}),
    userIds: [...(input.userIds ?? [])],
  };
}

function mapDisplayUserIdentity(
  u: DisplayUserIdentity,
): EngineDisplayUserIdentity {
  return {
    displayName: u.displayName ?? null,
    fallbackLabel: u.fallbackLabel,
    isSelf: u.isSelf,
    profileDocumentId: u.profileDocumentId ?? null,
    rosterStatus: u.rosterStatus ?? null,
    userId: u.userId,
  };
}

function mapDisplayDeviceIdentity(
  d: DisplayDeviceIdentity,
): EngineDisplayDeviceIdentity {
  return {
    deviceId: d.deviceId,
    deviceLabel: d.deviceLabel ?? null,
    fallbackLabel: d.fallbackLabel,
    isCurrentDevice: d.isCurrentDevice,
  };
}

export function mapResolveDisplayIdentitiesResponse(
  res: ResolveDisplayIdentitiesResponse,
): EngineResolveDisplayIdentitiesResult {
  return {
    devices: res.devices.map(mapDisplayDeviceIdentity),
    users: res.users.map(mapDisplayUserIdentity),
  };
}

function mapOrgState(s: OrgStateSummary): EngineOrgStateSummary {
  return {
    cursor: s.cursor ?? null,
    memberGroupId: s.memberGroupId ?? null,
    memberGroupStateHash: s.memberGroupStateHash ?? null,
    organizationId: s.organizationId,
    organizationKeyEpoch: optNum(s.organizationKeyEpoch),
    organizationKeyFingerprint: s.organizationKeyFingerprint ?? null,
    organizationMemberCount: optNum(s.organizationMemberCount),
    organizationStateHash: s.organizationStateHash ?? null,
    organizationStateVersion: optNum(s.organizationStateVersion),
    profileDocumentId: s.profileDocumentId ?? null,
    updatedAt: s.updatedAt,
  };
}

export function mapOrgReadModel(rm: OrgReadModel): EngineOrgReadModelResult {
  return {
    appliedCursor: rm.appliedCursor ?? null,
    dataUsage: rm.dataUsage ? mapOrgDataUsage(rm.dataUsage) : null,
    directoryUsers: rm.directoryUsers.map(mapOrgDirectoryUser),
    grants: rm.grants.map((g) => ({
      accessLevel: g.accessLevel,
      containerDisplayName: g.containerName ?? null,
      containerId: g.containerId,
      createdAt: g.createdAt,
      depth: Number(g.depth),
      groupName: g.groupName ?? null,
      isBuiltin: g.isBuiltin,
      metadataAccessEpoch: Number(g.metadataAccessEpoch),
      metadataAccessStateHash: g.metadataAccessStateHash,
      metadataDocumentId: g.metadataDocumentId ?? null,
      parentId: g.parentId ?? null,
      signingKeyFingerprint: g.signingKeyFingerprint ?? null,
      subjectId: g.subjectId,
      subjectType: g.subjectType,
      updatedAt: g.updatedAt,
    })),
    groupMembers: rm.groupMembers.map((m) => ({
      groupId: m.groupId,
      role: m.role,
      stateHash: m.stateHash ?? null,
      userId: m.userId,
    })),
    groups: rm.groups.map((g) => ({
      createdAt: g.createdAt,
      groupId: g.groupId,
      isBuiltin: g.isBuiltin,
      keyEpoch: optNum(g.keyEpoch),
      keyFingerprint: g.keyFingerprint ?? null,
      memberCount: optNum(g.memberCount),
      membersStateHash: g.membersStateHash ?? null,
      name: g.name,
      nameUnreadable: g.nameUnreadable,
      stateHash: g.stateHash ?? null,
      stateVersion: optNum(g.stateVersion),
    })),
    organizationId: rm.organizationId,
    paused: rm.paused,
    requesterIsAdmin: rm.requesterIsAdmin,
    state: rm.state ? mapOrgState(rm.state) : null,
  };
}

export function mapOrgReadModelResponse(
  res: GetOrgReadModelResponse,
): EngineOrgReadModelResult {
  if (!res.readModel) {
    throw new Error("EngineOrgService/GetOrgReadModel missing read_model");
  }
  return mapOrgReadModel(res.readModel);
}

export function mapOrgSyncPausesResponse(
  res: ListOrgSyncPausesResponse,
): EngineOrgSyncPausesResult {
  return {
    pausedOrganizationIds: [...res.pausedOrganizationIds],
    resumeResets: Object.fromEntries(Object.entries(res.resumeResets)),
  };
}

function decodeIntentLane(lane: string): EngineLocalIntentSummary["lane"] {
  if (isEngineLocalIntentLane(lane)) return lane;
  throw new Error(`Invalid local intent lane: ${lane}`);
}

function decodeIntentStatus(
  status: string,
): EngineLocalIntentSummary["syncStatus"] {
  if (isEngineLocalIntentStatus(status)) return status;
  throw new Error(`Invalid local intent status: ${status}`);
}

export function mapLocalIntent(
  r: LocalIntentSummary,
): EngineLocalIntentSummary {
  return {
    createdAt: r.createdAt,
    failureCode: r.failureCode ?? null,
    holdKind: r.holdKind ?? null,
    holdSince: r.holdSince ?? null,
    id: r.id,
    intentType: r.intentType,
    lane: decodeIntentLane(r.lane),
    lastAttemptedAt: r.lastAttemptedAt ?? null,
    lastError: r.lastError ?? null,
    localId: r.localId ?? null,
    sourceContainerId: r.sourceContainerId ?? null,
    subjectId: r.subjectId,
    syncStatus: decodeIntentStatus(r.syncStatus),
    targetContainerId: r.targetContainerId,
    updatedAt: r.updatedAt,
  };
}

export function mapLocalSyncNotice(
  n: LocalSyncNoticeSummary,
): EngineLocalSyncNoticeSummary {
  return {
    createdAt: n.createdAt,
    id: n.id,
    kind: n.kind,
    message: n.message,
    objectId: n.objectId,
    organizationId: n.organizationId ?? null,
    refusalCode: n.refusalCode,
  };
}

export function mapSecurityIncident(
  i: SecurityIncidentSummary,
): EngineSecurityIncidentSummary {
  return {
    code: i.code,
    detectedAt: i.detectedAt,
    evidenceHashes: { ...i.evidenceHashes },
    id: i.id,
    lastDetectedAt: i.lastDetectedAt,
    objectId: i.objectId ?? null,
    objectKind: i.objectKind,
    occurrenceCount: Number(i.occurrenceCount),
    operation: i.operation,
    organizationId: i.organizationId ?? null,
    trustDomain: i.trustDomain ?? null,
  };
}

export function buildRecordSecurityIncidentRequest(
  input: EngineRecordSecurityIncidentInput,
) {
  return {
    code: input.code,
    ...(input.detectedAt !== undefined ? { detectedAt: input.detectedAt } : {}),
    evidenceHashes: input.evidenceHashes
      ? encodeWellFormedStringMap(input.evidenceHashes, "evidenceHashes")
      : {},
    ...(input.lastDetectedAt !== undefined
      ? { lastDetectedAt: input.lastDetectedAt }
      : {}),
    ...(input.objectId !== undefined && input.objectId !== null
      ? { objectId: input.objectId }
      : {}),
    objectKind: input.objectKind,
    ...(input.occurrenceCount !== undefined
      ? {
          occurrenceCount: toOptionalBigInt(
            input.occurrenceCount,
            "occurrenceCount",
            false,
          ),
        }
      : {}),
    operation: input.operation,
    ...(input.organizationId !== undefined && input.organizationId !== null
      ? { organizationId: input.organizationId }
      : {}),
    ...(input.trustDomain !== undefined && input.trustDomain !== null
      ? { trustDomain: input.trustDomain }
      : {}),
  };
}

export function mapDeviceEnrollment(
  e: DeviceEnrollmentSummary,
): EngineDeviceEnrollmentSummary {
  return {
    chainStateHash: e.chainStateHash,
    chainVersion: Number(e.chainVersion),
    contactsSystemSlotV2: e.contactsSystemSlotV2 ?? null,
    deviceId: e.deviceId,
    encapsulationPublicKey: e.encapsulationPublicKey,
    identityTrustDomain: e.identityTrustDomain,
    keyEpochCount: Number(e.keyEpochCount),
    keyRotationMarked: e.keyRotationMarked,
    signingPublicKey: e.signingPublicKey,
    status: e.status,
    updatedAt: e.updatedAt,
    userId: e.userId,
  };
}

export function buildListLocalIntentsRequest(
  options?: EngineListLocalIntentsOptions,
) {
  return {
    ...(options?.lane !== undefined ? { lane: options.lane } : {}),
    ...(options?.limit !== undefined
      ? { limit: toOptionalUint32(options.limit, "limit") }
      : {}),
    ...(options?.status !== undefined ? { status: options.status } : {}),
  };
}

export function buildLimitOnlyRequest(limit?: number) {
  return limit !== undefined ? { limit: toOptionalUint32(limit, "limit") } : {};
}

export function buildGetOrganizationRootRequest(
  input: EngineOrganizationRootInput,
) {
  return {
    identityTrustDomain: input.identityTrustDomain,
    organizationId: input.organizationId ?? "",
    ...(input.ownerUserId !== null ? { ownerUserId: input.ownerUserId } : {}),
    ...(input.rootSigningPublicKey != null
      ? { rootSigningPublicKey: input.rootSigningPublicKey }
      : {}),
  };
}

export function mapOrganizationRootResponse(
  res: GetOrganizationRootResponse,
): EngineOrganizationRootResult {
  return {
    localRootContainerId: res.localRootContainerId ?? null,
    rootContainerId: res.rootContainerId ?? null,
  };
}
