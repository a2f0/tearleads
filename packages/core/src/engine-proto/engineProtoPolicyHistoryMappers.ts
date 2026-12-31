import { ErrorCode } from "../generated/tearleads/core/v1/rpc_pb";
import {
  type GetLocalPolicyHistoryPageResponse,
  type LocalPolicyHistoryPage,
  type PolicyHistoryEntry,
  type PolicyHistoryGrantChange,
  type PolicyHistoryGroupChange,
  PolicyHistoryGroupDetailsStatus,
  type PolicyHistoryMemberChange,
  PolicyHistoryPrincipalType,
} from "../generated/tearleads/engine/v1/org_policy_history_pb";
import { TearleadsCoreError } from "../rpc";

export type EngineLocalPolicyHistoryPrincipalType = "organization" | "group";

export type EngineLocalPolicyHistoryGroupDetailsStatus =
  "ready" | "pending" | "unavailable";

export interface EngineLocalPolicyHistoryPageInput {
  readonly organizationId: string;
  readonly principalType: EngineLocalPolicyHistoryPrincipalType;
  readonly principalId: string;
  readonly pinnedStateHash: string;
  readonly beforeVersion?: number | undefined;
}

export interface EngineLocalPolicyHistoryMemberChange {
  readonly changeType: string;
  readonly userId: string;
  readonly previousRole: string | null;
  readonly nextRole: string | null;
}

export interface EngineLocalPolicyHistoryGrantChange {
  readonly containerId: string;
  readonly previousAccess: string | null;
  readonly nextAccess: string | null;
}

export interface EngineLocalPolicyHistoryGroupChange {
  readonly groupId: string;
  readonly changeType: string;
  readonly previousVersion: number | null;
  readonly version: number;
  readonly previousKeyEpoch: number | null;
  readonly keyEpoch: number;
  readonly groupDetailsStatus: EngineLocalPolicyHistoryGroupDetailsStatus;
  readonly changes: EngineLocalPolicyHistoryMemberChange[] | null;
  readonly grantChanges: EngineLocalPolicyHistoryGrantChange[] | null;
}

export interface EngineLocalPolicyHistoryEntry {
  readonly version: number;
  readonly stateHash: string;
  readonly keyEpoch: number;
  readonly memberCount: number;
  readonly signerUserId: string;
  readonly signerUserKeyFingerprint: string;
  readonly signedAt: string;
  readonly createdAt: string;
  readonly changes: EngineLocalPolicyHistoryMemberChange[];
  readonly groupChanges: EngineLocalPolicyHistoryGroupChange[] | null;
}

export interface EngineLocalPolicyHistoryPage {
  readonly principalType: EngineLocalPolicyHistoryPrincipalType;
  readonly principalId: string;
  readonly nextBeforeVersion: number | null;
  readonly entries: EngineLocalPolicyHistoryEntry[];
  readonly isComplete: boolean;
}

const PRINCIPAL_TYPE_TO_PROTO: Readonly<
  Record<EngineLocalPolicyHistoryPrincipalType, PolicyHistoryPrincipalType>
> = {
  group: PolicyHistoryPrincipalType.GROUP,
  organization: PolicyHistoryPrincipalType.ORGANIZATION,
};

const PROTO_TO_PRINCIPAL_TYPE: ReadonlyMap<
  PolicyHistoryPrincipalType,
  EngineLocalPolicyHistoryPrincipalType
> = new Map([
  [PolicyHistoryPrincipalType.ORGANIZATION, "organization"],
  [PolicyHistoryPrincipalType.GROUP, "group"],
]);

const PROTO_TO_GROUP_DETAILS_STATUS: ReadonlyMap<
  PolicyHistoryGroupDetailsStatus,
  EngineLocalPolicyHistoryGroupDetailsStatus
> = new Map([
  [PolicyHistoryGroupDetailsStatus.READY, "ready"],
  [PolicyHistoryGroupDetailsStatus.PENDING, "pending"],
  [PolicyHistoryGroupDetailsStatus.UNAVAILABLE, "unavailable"],
]);

function encodePrincipalType(
  kind: EngineLocalPolicyHistoryPrincipalType,
): PolicyHistoryPrincipalType {
  const encoded = PRINCIPAL_TYPE_TO_PROTO[kind];
  if (encoded !== undefined) return encoded;
  throw new TearleadsCoreError(
    ErrorCode.INVALID_ARGUMENT,
    `unsupported policy history principalType '${String(kind)}'`,
  );
}

function decodePrincipalType(
  kind: PolicyHistoryPrincipalType,
): EngineLocalPolicyHistoryPrincipalType {
  const decoded = PROTO_TO_PRINCIPAL_TYPE.get(kind);
  if (decoded !== undefined) return decoded;
  throw new Error(`Invalid policy history principalType: ${String(kind)}`);
}

function decodeGroupDetailsStatus(
  status: PolicyHistoryGroupDetailsStatus,
): EngineLocalPolicyHistoryGroupDetailsStatus {
  const decoded = PROTO_TO_GROUP_DETAILS_STATUS.get(status);
  if (decoded !== undefined) return decoded;
  throw new Error(
    `Invalid policy history groupDetailsStatus: ${String(status)}`,
  );
}

function mapMemberChange(
  c: PolicyHistoryMemberChange,
): EngineLocalPolicyHistoryMemberChange {
  return {
    changeType: c.changeType,
    nextRole: c.nextRole ?? null,
    previousRole: c.previousRole ?? null,
    userId: c.userId,
  };
}

function mapGrantChange(
  c: PolicyHistoryGrantChange,
): EngineLocalPolicyHistoryGrantChange {
  return {
    containerId: c.containerId,
    nextAccess: c.nextAccess ?? null,
    previousAccess: c.previousAccess ?? null,
  };
}

function mapGroupChange(
  c: PolicyHistoryGroupChange,
): EngineLocalPolicyHistoryGroupChange {
  return {
    changes: c.hasDetails ? c.changes.map(mapMemberChange) : null,
    changeType: c.changeType,
    grantChanges: c.hasDetails ? c.grantChanges.map(mapGrantChange) : null,
    groupDetailsStatus: decodeGroupDetailsStatus(c.groupDetailsStatus),
    groupId: c.groupId,
    keyEpoch: Number(c.keyEpoch),
    previousKeyEpoch:
      c.previousKeyEpoch !== undefined ? Number(c.previousKeyEpoch) : null,
    previousVersion:
      c.previousVersion !== undefined ? Number(c.previousVersion) : null,
    version: Number(c.version),
  };
}

function mapEntry(e: PolicyHistoryEntry): EngineLocalPolicyHistoryEntry {
  return {
    changes: e.changes.map(mapMemberChange),
    createdAt: e.createdAt,
    groupChanges: e.hasGroupChanges ? e.groupChanges.map(mapGroupChange) : null,
    keyEpoch: Number(e.keyEpoch),
    memberCount: Number(e.memberCount),
    signedAt: e.signedAt,
    signerUserId: e.signerUserId,
    signerUserKeyFingerprint: e.signerUserKeyFingerprint,
    stateHash: e.stateHash,
    version: Number(e.version),
  };
}

function mapLocalPolicyHistoryPage(
  page: LocalPolicyHistoryPage,
): EngineLocalPolicyHistoryPage {
  return {
    entries: page.entries.map(mapEntry),
    isComplete: page.isComplete,
    nextBeforeVersion:
      page.nextBeforeVersion !== undefined
        ? Number(page.nextBeforeVersion)
        : null,
    principalId: page.principalId,
    principalType: decodePrincipalType(page.principalType),
  };
}

function encodeBeforeVersion(value: number): bigint {
  if (!Number.isSafeInteger(value) || value < 2) {
    throw new TearleadsCoreError(
      ErrorCode.INVALID_ARGUMENT,
      "beforeVersion must be a safe integer >= 2",
    );
  }
  return BigInt(value);
}

export function buildGetLocalPolicyHistoryPageRequest(
  input: EngineLocalPolicyHistoryPageInput,
) {
  return {
    ...(input.beforeVersion !== undefined
      ? { beforeVersion: encodeBeforeVersion(input.beforeVersion) }
      : {}),
    organizationId: input.organizationId,
    pinnedStateHash: input.pinnedStateHash,
    principalId: input.principalId,
    principalType: encodePrincipalType(input.principalType),
  };
}

export function mapLocalPolicyHistoryPageResponse(
  res: GetLocalPolicyHistoryPageResponse,
): EngineLocalPolicyHistoryPage | null {
  return res.page ? mapLocalPolicyHistoryPage(res.page) : null;
}
