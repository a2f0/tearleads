import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import {
  accessManifests,
  groups,
  organizationGroupTombstones,
  principalStates,
  userDeviceStates,
} from "@tearleads/api-shared/schema";
import type { KnownTransparencyCheckpoints } from "@tearleads/validators/request";
import type {
  PrincipalStateResponse,
  TransparencyProofEnvelope,
} from "@tearleads/validators/response";
import { and, eq, inArray } from "drizzle-orm";
import { reportBackgroundFailure } from "../../diagnostics/reportBackgroundFailure";
import { resolveActiveTransparencyLogId } from "../../workflows/transparency/activeLog";
import type { CanonicalTransparencyLeaf } from "../../workflows/transparency/leafTypes";
import { prepareCanonicalTransparencyLeaf } from "../../workflows/transparency/leafValidate";
import {
  buildTransparencyProofEnvelope,
  resolveTransparencySigningKey,
} from "../../workflows/transparency/proofEnvelope";
import { TransparencyLogError } from "../../workflows/transparency/readLog";
import type { ApiServiceRuntime } from "../runtime";

export class TransparencyProofServiceError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409 | 500 | 503,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "TransparencyProofServiceError";
  }
}

export interface PrincipalPolicyTransparencyRef {
  readonly principalId: string;
  readonly principalType: "group" | "organization";
  readonly stateHash: string;
}

export function resolveRuntimeActiveTransparencyLogId(
  runtime: ApiServiceRuntime,
): string | null {
  return runtime.transparencyLogId === undefined
    ? resolveActiveTransparencyLogId()
    : runtime.transparencyLogId;
}

/**
 * Resolves a deduplicated multi-log Gate 3 [`TransparencyProofEnvelope`] for
 * `leaves` when an active transparency log is configured. Maps missing/inactive
 * log `404`s to `503` so business routes reserve `404` exclusively for missing
 * domain resources.
 */
export async function resolveServiceTransparencyProof(
  runtime: ApiServiceRuntime,
  leaves: readonly CanonicalTransparencyLeaf[],
  knownCheckpoints?: KnownTransparencyCheckpoints | undefined,
): Promise<TransparencyProofEnvelope | undefined> {
  const activeLogId = resolveRuntimeActiveTransparencyLogId(runtime);
  if (activeLogId === null || leaves.length === 0) {
    return undefined;
  }
  const prepared = await Promise.all(
    leaves.map((leaf) => prepareCanonicalTransparencyLeaf(leaf)),
  );
  try {
    return await buildTransparencyProofEnvelope({
      db: runtime.db,
      ...(knownCheckpoints === undefined ? {} : { knownCheckpoints }),
      logId: activeLogId,
      reportFailure:
        runtime.reportTransparencyFailure ?? reportBackgroundFailure,
      requiredLeafHashes: prepared.map((entry) => entry.leafHash),
      signingKey: () =>
        resolveTransparencySigningKey(
          activeLogId,
          runtime.transparencySigningKeys,
        ),
    });
  } catch (error) {
    if (error instanceof TransparencyLogError) {
      throw new TransparencyProofServiceError(
        error.message,
        error.status === 404 ? 503 : error.status,
        { cause: error },
      );
    }
    throw error;
  }
}

function userDeviceStateTransparencyLeaf(input: {
  readonly deviceStateVersion: number;
  readonly keyEpoch: number;
  readonly prevStateHash: string | null;
  readonly stateHash: string;
  readonly userEncryptionKeyFingerprint: string;
  readonly userId: string;
}): CanonicalTransparencyLeaf {
  return {
    deviceStateVersion: input.deviceStateVersion,
    keyEpoch: input.keyEpoch,
    leafKind: "user_device_state_head",
    prevHash: input.prevStateHash,
    stateHash: input.stateHash,
    userEncryptionKeyFingerprint: input.userEncryptionKeyFingerprint,
    userId: input.userId,
  };
}

function principalPolicyTransparencyLeaf(
  organizationId: string,
  state: Pick<
    PrincipalStateResponse,
    | "keyEpoch"
    | "keyFingerprint"
    | "prevStateHash"
    | "principalId"
    | "principalType"
    | "stateHash"
    | "version"
  >,
): CanonicalTransparencyLeaf {
  return {
    keyEpoch: state.keyEpoch,
    keyFingerprint: state.keyFingerprint,
    leafKind: "principal_policy_head",
    organizationId,
    policyVersion: state.version,
    prevHash: state.prevStateHash,
    principalId: state.principalId,
    principalType: state.principalType,
    stateHash: state.stateHash,
  };
}

function accessManifestTransparencyLeaf(input: {
  readonly epoch: number;
  readonly manifestHash: string;
  readonly objectId: string;
  readonly objectKind: "container" | "document";
  readonly organizationId: string;
  readonly prevHash: string | null;
}): CanonicalTransparencyLeaf {
  return {
    epoch: input.epoch,
    leafKind: "access_manifest_head",
    manifestHash: input.manifestHash,
    objectId: input.objectId,
    objectKind: input.objectKind,
    organizationId: input.organizationId,
    prevHash: input.prevHash,
  };
}

export async function resolveUserDeviceStateTransparencyProof(
  runtime: ApiServiceRuntime,
  userId: string,
  versions: readonly number[],
  knownCheckpoints?: KnownTransparencyCheckpoints | undefined,
): Promise<TransparencyProofEnvelope | undefined> {
  if (resolveRuntimeActiveTransparencyLogId(runtime) === null) {
    return undefined;
  }
  const uniqueVersions = [...new Set(versions)];
  if (uniqueVersions.length === 0) {
    return undefined;
  }
  const rows = await runtime.db
    .select({
      keyEpoch: userDeviceStates.keyEpoch,
      prevStateHash: userDeviceStates.prevStateHash,
      stateHash: userDeviceStates.stateHash,
      userEncryptionKeyFingerprint:
        userDeviceStates.userEncryptionKeyFingerprint,
      userId: userDeviceStates.userId,
      version: userDeviceStates.version,
    })
    .from(userDeviceStates)
    .where(
      and(
        eq(userDeviceStates.userId, userId),
        inArray(userDeviceStates.version, uniqueVersions),
      ),
    );
  if (rows.length < uniqueVersions.length) {
    throw new TransparencyProofServiceError(
      "Required user device state is unavailable for transparency proof",
      409,
    );
  }
  return resolveServiceTransparencyProof(
    runtime,
    rows.map((row) =>
      userDeviceStateTransparencyLeaf({
        deviceStateVersion: row.version,
        keyEpoch: row.keyEpoch,
        prevStateHash: row.prevStateHash,
        stateHash: row.stateHash,
        userEncryptionKeyFingerprint: row.userEncryptionKeyFingerprint,
        userId: row.userId,
      }),
    ),
    knownCheckpoints,
  );
}

function principalRefKey(ref: PrincipalPolicyTransparencyRef): string {
  return `${ref.principalType}:${ref.principalId}:${ref.stateHash}`;
}

async function resolveGroupOrganizationIds(
  db: ApiDatabase,
  groupIds: readonly string[],
): Promise<Map<string, string>> {
  const orgByGroup = new Map<string, string>();
  if (groupIds.length === 0) {
    return orgByGroup;
  }
  const liveRows = await db
    .select({ id: groups.id, organizationId: groups.organizationId })
    .from(groups)
    .where(inArray(groups.id, [...groupIds]));
  for (const row of liveRows) {
    if (row.organizationId !== null) {
      orgByGroup.set(row.id, row.organizationId);
    }
  }
  const missingGroupIds = groupIds.filter((id) => !orgByGroup.has(id));
  if (missingGroupIds.length > 0) {
    const tombstoneRows = await db
      .select({
        groupId: organizationGroupTombstones.groupId,
        organizationId: organizationGroupTombstones.organizationId,
      })
      .from(organizationGroupTombstones)
      .where(inArray(organizationGroupTombstones.groupId, missingGroupIds));
    for (const row of tombstoneRows) {
      orgByGroup.set(row.groupId, row.organizationId);
    }
  }
  return orgByGroup;
}

async function loadPrincipalPolicyLeaves(
  db: ApiDatabase,
  uniqueRefs: readonly PrincipalPolicyTransparencyRef[],
): Promise<CanonicalTransparencyLeaf[]> {
  if (uniqueRefs.length === 0) {
    return [];
  }
  const stateHashes = [...new Set(uniqueRefs.map((ref) => ref.stateHash))];
  const rows = await db
    .select({
      keyEpoch: principalStates.keyEpoch,
      keyFingerprint: principalStates.keyFingerprint,
      prevStateHash: principalStates.prevStateHash,
      principalId: principalStates.principalId,
      principalType: principalStates.principalType,
      stateHash: principalStates.stateHash,
      version: principalStates.version,
    })
    .from(principalStates)
    .where(inArray(principalStates.stateHash, stateHashes));

  const rowByKey = new Map(rows.map((row) => [principalRefKey(row), row]));
  const groupIds = [
    ...new Set(
      uniqueRefs
        .filter((ref) => ref.principalType === "group")
        .map((ref) => ref.principalId),
    ),
  ];
  const orgByGroup = await resolveGroupOrganizationIds(db, groupIds);

  const leaves: CanonicalTransparencyLeaf[] = [];
  for (const ref of uniqueRefs) {
    const row = rowByKey.get(principalRefKey(ref));
    if (!row) {
      throw new TransparencyProofServiceError(
        "Required principal policy state is unavailable for transparency proof",
        409,
      );
    }
    const organizationId =
      row.principalType === "organization"
        ? row.principalId
        : orgByGroup.get(row.principalId);
    if (organizationId === undefined) {
      throw new TransparencyProofServiceError(
        "Missing owning organization for group transparency proof",
        409,
      );
    }
    leaves.push(principalPolicyTransparencyLeaf(organizationId, row));
  }
  return leaves;
}

async function loadAccessManifestLeavesByHash(
  db: ApiDatabase,
  uniqueManifestHashes: readonly string[],
): Promise<CanonicalTransparencyLeaf[]> {
  if (uniqueManifestHashes.length === 0) {
    return [];
  }
  const rows = await db
    .select({
      epoch: accessManifests.epoch,
      manifestHash: accessManifests.manifestHash,
      objectId: accessManifests.objectId,
      objectKind: accessManifests.objectKind,
      organizationId: accessManifests.organizationId,
      previousManifestHash: accessManifests.previousManifestHash,
    })
    .from(accessManifests)
    .where(inArray(accessManifests.manifestHash, [...uniqueManifestHashes]));
  if (rows.length < uniqueManifestHashes.length) {
    throw new TransparencyProofServiceError(
      "Required access manifest is unavailable for transparency proof",
      409,
    );
  }
  return rows.map((row) => {
    if (row.objectKind !== "container" && row.objectKind !== "document") {
      throw new TransparencyProofServiceError(
        `Unexpected manifest objectKind '${row.objectKind}' for transparency proof`,
        409,
      );
    }
    return accessManifestTransparencyLeaf({
      epoch: row.epoch,
      manifestHash: row.manifestHash,
      objectId: row.objectId,
      objectKind: row.objectKind,
      organizationId: row.organizationId,
      prevHash: row.previousManifestHash,
    });
  });
}

export async function resolvePrincipalPolicyTransparencyProof(
  runtime: ApiServiceRuntime,
  input: {
    readonly containerManifestHashes?: readonly string[] | undefined;
    readonly principalRefs: readonly PrincipalPolicyTransparencyRef[];
  },
  knownCheckpoints?: KnownTransparencyCheckpoints | undefined,
): Promise<TransparencyProofEnvelope | undefined> {
  if (resolveRuntimeActiveTransparencyLogId(runtime) === null) {
    return undefined;
  }
  const refMap = new Map<string, PrincipalPolicyTransparencyRef>();
  for (const ref of input.principalRefs) {
    refMap.set(principalRefKey(ref), ref);
  }
  const uniqueRefs = [...refMap.values()];
  const uniqueManifestHashes = [
    ...new Set(input.containerManifestHashes ?? []),
  ];
  if (uniqueRefs.length === 0 && uniqueManifestHashes.length === 0) {
    return undefined;
  }
  const [policyLeaves, manifestLeaves] = await Promise.all([
    loadPrincipalPolicyLeaves(runtime.db, uniqueRefs),
    loadAccessManifestLeavesByHash(runtime.db, uniqueManifestHashes),
  ]);
  return resolveServiceTransparencyProof(
    runtime,
    [...policyLeaves, ...manifestLeaves],
    knownCheckpoints,
  );
}
