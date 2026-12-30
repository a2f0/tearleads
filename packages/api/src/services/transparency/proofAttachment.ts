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
  MAX_ENVELOPE_REQUIRED_LEAVES,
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

export interface TransparencyProofResolutionOptions {
  readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
  /**
   * When `true`, the caller has already committed a database mutation before
   * resolving its transparency proof. Any proof-resolution failure (including
   * quarantined-leaf `409` or shape/limit `400`) is normalized to `503` so
   * clients never mistake a post-commit proof error for a pre-commit refusal
   * or lost concurrency race.
   */
  readonly postCommit?: boolean | undefined;
}

function normalizeProofErrorStatus(
  status: 400 | 404 | 409 | 500 | 503,
  postCommit: boolean,
): 400 | 409 | 500 | 503 {
  if (postCommit) {
    return 503;
  }
  return status === 404 ? 503 : status;
}

export function wrapPostCommitProofError(
  error: unknown,
): TransparencyProofServiceError {
  if (error instanceof TransparencyProofServiceError) {
    return error.status === 503
      ? error
      : new TransparencyProofServiceError(error.message, 503, { cause: error });
  }
  if (error instanceof TransparencyLogError) {
    return new TransparencyProofServiceError(error.message, 503, {
      cause: error,
    });
  }
  return new TransparencyProofServiceError(
    "Transparency proof unavailable after commit",
    503,
    { cause: error },
  );
}

/**
 * Resolves a deduplicated multi-log Gate 3 [`TransparencyProofEnvelope`] for
 * `leaves` when an active transparency log is configured. Maps missing/inactive
 * log `404`s to `503` so business routes reserve `404` exclusively for missing
 * domain resources, and maps every failure (including leaf preparation and
 * unexpected storage errors) to `503` when `postCommit: true`.
 */
export async function resolveServiceTransparencyProof(
  runtime: ApiServiceRuntime,
  leaves: readonly CanonicalTransparencyLeaf[],
  options: TransparencyProofResolutionOptions = {},
): Promise<TransparencyProofEnvelope | undefined> {
  const { knownCheckpoints, postCommit = false } = options;
  const activeLogId = resolveRuntimeActiveTransparencyLogId(runtime);
  if (activeLogId === null || leaves.length === 0) {
    return undefined;
  }
  try {
    const prepared = await Promise.all(
      leaves.map((leaf) => prepareCanonicalTransparencyLeaf(leaf)),
    );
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
    if (postCommit) {
      throw wrapPostCommitProofError(error);
    }
    if (error instanceof TransparencyLogError) {
      throw new TransparencyProofServiceError(
        error.message,
        normalizeProofErrorStatus(error.status, false),
        { cause: error },
      );
    }
    throw error;
  }
}

export const USER_DEVICE_STATE_LEAF_COLUMNS = {
  keyEpoch: userDeviceStates.keyEpoch,
  prevStateHash: userDeviceStates.prevStateHash,
  stateHash: userDeviceStates.stateHash,
  userEncryptionKeyFingerprint: userDeviceStates.userEncryptionKeyFingerprint,
  userId: userDeviceStates.userId,
  version: userDeviceStates.version,
} as const;

export const PRINCIPAL_STATE_LEAF_COLUMNS = {
  keyEpoch: principalStates.keyEpoch,
  keyFingerprint: principalStates.keyFingerprint,
  prevStateHash: principalStates.prevStateHash,
  principalId: principalStates.principalId,
  principalType: principalStates.principalType,
  stateHash: principalStates.stateHash,
  version: principalStates.version,
} as const;

export function userDeviceStateTransparencyLeaf(input: {
  readonly keyEpoch: number;
  readonly prevStateHash: string | null;
  readonly stateHash: string;
  readonly userEncryptionKeyFingerprint: string;
  readonly userId: string;
  readonly version: number;
}): CanonicalTransparencyLeaf {
  return {
    deviceStateVersion: input.version,
    keyEpoch: input.keyEpoch,
    leafKind: "user_device_state_head",
    prevHash: input.prevStateHash,
    stateHash: input.stateHash,
    userEncryptionKeyFingerprint: input.userEncryptionKeyFingerprint,
    userId: input.userId,
  };
}

export function principalPolicyTransparencyLeaf(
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
  options: TransparencyProofResolutionOptions = {},
): Promise<TransparencyProofEnvelope | undefined> {
  if (resolveRuntimeActiveTransparencyLogId(runtime) === null) {
    return undefined;
  }
  const postCommit = options.postCommit ?? false;
  const uniqueVersions = [...new Set(versions)];
  if (uniqueVersions.length === 0) {
    return undefined;
  }
  try {
    const rows = await runtime.db
      .select(USER_DEVICE_STATE_LEAF_COLUMNS)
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
        normalizeProofErrorStatus(409, postCommit),
      );
    }
    return await resolveServiceTransparencyProof(
      runtime,
      rows.map(userDeviceStateTransparencyLeaf),
      options,
    );
  } catch (error) {
    if (postCommit) {
      throw wrapPostCommitProofError(error);
    }
    throw error;
  }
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

type PrincipalStateLeafRow = {
  readonly keyEpoch: number;
  readonly keyFingerprint: string;
  readonly prevStateHash: string | null;
  readonly principalId: string;
  readonly principalType: "group" | "organization";
  readonly stateHash: string;
  readonly version: number;
};

function resolvePrincipalPolicyLeafRow(
  ref: PrincipalPolicyTransparencyRef,
  rowByKey: ReadonlyMap<string, PrincipalStateLeafRow>,
  orgByGroup: ReadonlyMap<string, string>,
  allowMissing: boolean,
): CanonicalTransparencyLeaf | null {
  const row = rowByKey.get(principalRefKey(ref));
  if (!row) {
    if (allowMissing) return null;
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
    if (allowMissing) return null;
    throw new TransparencyProofServiceError(
      "Missing owning organization for group transparency proof",
      409,
    );
  }
  return principalPolicyTransparencyLeaf(organizationId, row);
}

export async function loadPrincipalPolicyLeaves(
  db: ApiDatabase,
  uniqueRefs: readonly PrincipalPolicyTransparencyRef[],
  options: { readonly allowMissing?: boolean | undefined } = {},
): Promise<CanonicalTransparencyLeaf[]> {
  if (uniqueRefs.length === 0) return [];
  const rowByKey = new Map<string, PrincipalStateLeafRow>();
  const principalTypes = [...new Set(uniqueRefs.map((r) => r.principalType))];
  // Query per principalType with (principalType, principalId, stateHash) so
  // Postgres uses principal_states_principal_state_hash_idx instead of a scan.
  const batches = await Promise.all(
    principalTypes.map((principalType) => {
      const forType = uniqueRefs.filter(
        (r) => r.principalType === principalType,
      );
      return db
        .select(PRINCIPAL_STATE_LEAF_COLUMNS)
        .from(principalStates)
        .where(
          and(
            eq(principalStates.principalType, principalType),
            inArray(principalStates.principalId, [
              ...new Set(forType.map((r) => r.principalId)),
            ]),
            inArray(principalStates.stateHash, [
              ...new Set(forType.map((r) => r.stateHash)),
            ]),
          ),
        );
    }),
  );
  for (const rows of batches) {
    for (const row of rows) rowByKey.set(principalRefKey(row), row);
  }
  const groupIds = [
    ...new Set(
      uniqueRefs
        .filter((r) => r.principalType === "group")
        .map((r) => r.principalId),
    ),
  ];
  const orgByGroup = await resolveGroupOrganizationIds(db, groupIds);
  const allowMissing = options.allowMissing ?? false;
  const leaves: CanonicalTransparencyLeaf[] = [];
  for (const ref of uniqueRefs) {
    const leaf = resolvePrincipalPolicyLeafRow(
      ref,
      rowByKey,
      orgByGroup,
      allowMissing,
    );
    if (leaf) leaves.push(leaf);
  }
  return leaves;
}

export async function loadAccessManifestLeavesByHash(
  db: ApiDatabase,
  uniqueManifestHashes: readonly string[],
  options: { readonly allowMissing?: boolean | undefined } = {},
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
  if (!options.allowMissing && rows.length < uniqueManifestHashes.length) {
    throw new TransparencyProofServiceError(
      "Required access manifest is unavailable for transparency proof",
      409,
    );
  }
  const leaves: CanonicalTransparencyLeaf[] = [];
  for (const row of rows) {
    if (row.objectKind !== "container" && row.objectKind !== "document") {
      if (options.allowMissing) continue;
      throw new TransparencyProofServiceError(
        `Unexpected manifest objectKind '${row.objectKind}' for transparency proof`,
        409,
      );
    }
    leaves.push(
      accessManifestTransparencyLeaf({
        epoch: row.epoch,
        manifestHash: row.manifestHash,
        objectId: row.objectId,
        objectKind: row.objectKind,
        organizationId: row.organizationId,
        prevHash: row.previousManifestHash,
      }),
    );
  }
  return leaves;
}

export async function resolvePrincipalPolicyTransparencyProof(
  runtime: ApiServiceRuntime,
  input: {
    readonly containerManifestHashes?: readonly string[] | undefined;
    readonly principalRefs: readonly PrincipalPolicyTransparencyRef[];
  },
  options: TransparencyProofResolutionOptions = {},
): Promise<TransparencyProofEnvelope | undefined> {
  if (resolveRuntimeActiveTransparencyLogId(runtime) === null) {
    return undefined;
  }
  const postCommit = options.postCommit ?? false;
  const refMap = new Map<string, PrincipalPolicyTransparencyRef>();
  for (const ref of input.principalRefs) {
    refMap.set(principalRefKey(ref), ref);
  }
  const uniqueRefs = [...refMap.values()];
  // Policy commits with large staged carried-rekey batches (up to
  // MAX_STAGED_CARRIED_REKEYS = 1,024 plus direct grants) can exceed a single
  // envelope's inclusion limit. Keep every principal policy head in the inline
  // envelope and cap inline container manifests to the remaining budget so a
  // committed revocation never fails with 400 on first attempt or replay;
  // callers can verify any overflow manifests against the same signed
  // checkpoint via GET /transparency/logs/{logId}/proofs/inclusion.
  const manifestBudget = Math.max(
    0,
    MAX_ENVELOPE_REQUIRED_LEAVES - uniqueRefs.length,
  );
  const uniqueManifestHashes = [
    ...new Set(input.containerManifestHashes ?? []),
  ].slice(0, manifestBudget);
  if (uniqueRefs.length === 0 && uniqueManifestHashes.length === 0) {
    return undefined;
  }
  try {
    const [policyLeaves, manifestLeaves] = await Promise.all([
      loadPrincipalPolicyLeaves(runtime.db, uniqueRefs),
      loadAccessManifestLeavesByHash(runtime.db, uniqueManifestHashes),
    ]);
    return await resolveServiceTransparencyProof(
      runtime,
      [...policyLeaves, ...manifestLeaves],
      options,
    );
  } catch (error) {
    if (postCommit) {
      throw wrapPostCommitProofError(error);
    }
    throw error;
  }
}
