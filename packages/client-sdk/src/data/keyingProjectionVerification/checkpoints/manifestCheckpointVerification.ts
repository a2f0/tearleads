import {
  type AccessManifest,
  type AccessManifestCheckpoint,
  type VerifiedAccessManifestCheckpointEvidence,
  verifyAccessManifestLocalCheckpoint,
} from "@tearleads/crypto";
import type { AccessManifestBundleWireResponse } from "@tearleads/validators/response";
import { KeyingCheckpointRepository } from "../../persistence/keyingCheckpoints/keyingCheckpointRepository";
import type { ExecSql } from "../../sqlite/sqlSchema";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseBundleCheckpointIdentity(
  manifest: unknown,
): Pick<
  AccessManifestCheckpoint,
  "objectKind" | "organizationId" | "objectId"
> | null {
  if (!isPlainObject(manifest)) return null;
  const { objectId, objectKind, organizationId } = manifest;
  if (
    (objectKind !== "container" && objectKind !== "document") ||
    typeof organizationId !== "string" ||
    organizationId.length === 0 ||
    typeof objectId !== "string" ||
    objectId.length === 0
  ) {
    return null;
  }
  return { objectId, objectKind, organizationId };
}

/**
 * Preloads local access-manifest checkpoints for all candidate bundles in one
 * verification pass so path verification avoids per-hop SQLite round trips.
 * Malformed bundle JSON is ignored here and rejected by manifest verification.
 */
export async function preloadLocalAccessManifestCheckpoints(input: {
  readonly bundles: Iterable<AccessManifestBundleWireResponse>;
  readonly execSql: ExecSql;
  readonly localCheckpoints: Map<string, AccessManifestCheckpoint | null>;
}): Promise<void> {
  const identitiesByKey = new Map<
    string,
    Pick<AccessManifestCheckpoint, "objectKind" | "organizationId" | "objectId">
  >();
  for (const bundle of input.bundles) {
    const identity = parseBundleCheckpointIdentity(bundle.manifest);
    if (!identity) continue;
    const key = JSON.stringify([
      identity.objectKind,
      identity.organizationId,
      identity.objectId,
    ]);
    if (!input.localCheckpoints.has(key)) {
      identitiesByKey.set(key, identity);
    }
  }
  if (identitiesByKey.size <= 1) return;
  const loaded = await new KeyingCheckpointRepository(
    input.execSql,
  ).loadAccessManifestCheckpoints([...identitiesByKey.values()]);
  for (const [key, identity] of identitiesByKey) {
    const pin = loaded.get(key) ?? null;
    input.localCheckpoints.set(key, pin ? { ...identity, ...pin } : null);
  }
}

/**
 * The local checkpoint for one object, read once per verification: every
 * checkpoint-enforced element of a served path reads its own checkpoint,
 * and the atomic advance re-validates every checkpoint at commit.
 */
async function loadLocalAccessManifestCheckpoint(input: {
  readonly execSql: ExecSql;
  readonly localCheckpoints: Map<string, AccessManifestCheckpoint | null>;
  readonly objectId: string;
  readonly objectKind: AccessManifest["objectKind"];
  readonly organizationId: string;
}): Promise<AccessManifestCheckpoint | null> {
  const key = JSON.stringify([
    input.objectKind,
    input.organizationId,
    input.objectId,
  ]);
  const cached = input.localCheckpoints.get(key);
  if (cached !== undefined) return cached;
  const loaded = await new KeyingCheckpointRepository(
    input.execSql,
  ).loadAccessManifestCheckpoint(
    input.objectKind,
    input.organizationId,
    input.objectId,
  );
  input.localCheckpoints.set(key, loaded);
  return loaded;
}

interface ManifestCheckpointVerificationInput<
  TManifest extends VerifiedAccessManifestCheckpointEvidence,
> {
  readonly checkpointPredecessors: readonly TManifest[];
  readonly localCheckpoint: AccessManifestCheckpoint | null;
}

function isCheckpointPredecessor(input: {
  readonly candidate: VerifiedAccessManifestCheckpointEvidence;
  readonly current: AccessManifest;
  readonly localCheckpoint: AccessManifestCheckpoint;
}): boolean {
  const candidate = input.candidate.checkpoint;
  return (
    candidate.objectKind === input.current.objectKind &&
    candidate.organizationId === input.current.organizationId &&
    candidate.objectId === input.current.objectId &&
    candidate.epoch > input.localCheckpoint.epoch &&
    candidate.epoch < input.current.epoch
  );
}

export async function loadManifestCheckpointVerification<
  TManifest extends VerifiedAccessManifestCheckpointEvidence,
>(input: {
  readonly current: AccessManifest;
  readonly execSql: ExecSql;
  readonly localCheckpoints: Map<string, AccessManifestCheckpoint | null>;
  readonly verifiedManifests: ReadonlyMap<string, TManifest>;
}): Promise<ManifestCheckpointVerificationInput<TManifest>> {
  const localCheckpoint = await loadLocalAccessManifestCheckpoint({
    execSql: input.execSql,
    localCheckpoints: input.localCheckpoints,
    objectId: input.current.objectId,
    objectKind: input.current.objectKind,
    organizationId: input.current.organizationId,
  });
  const checkpointPredecessors = localCheckpoint
    ? [...input.verifiedManifests.values()]
        .filter((candidate) =>
          isCheckpointPredecessor({
            candidate,
            current: input.current,
            localCheckpoint,
          }),
        )
        .sort((left, right) => left.checkpoint.epoch - right.checkpoint.epoch)
    : [];
  return { checkpointPredecessors, localCheckpoint };
}

export async function verifyCachedManifestCheckpoint(input: {
  readonly current: VerifiedAccessManifestCheckpointEvidence;
  readonly execSql: ExecSql;
  readonly localCheckpoints: Map<string, AccessManifestCheckpoint | null>;
  readonly verifiedManifests: ReadonlyMap<
    string,
    VerifiedAccessManifestCheckpointEvidence
  >;
}): Promise<void> {
  const checkpoint = await loadManifestCheckpointVerification({
    current: input.current.manifest,
    execSql: input.execSql,
    localCheckpoints: input.localCheckpoints,
    verifiedManifests: input.verifiedManifests,
  });
  verifyAccessManifestLocalCheckpoint({
    checkpointPredecessors: checkpoint.checkpointPredecessors,
    current: {
      ...input.current.checkpoint,
      previousManifestHash: input.current.manifest.previousManifestHash,
    },
    localCheckpoint: checkpoint.localCheckpoint,
  });
}
