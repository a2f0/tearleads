import type { ServedAccessManifestBundleWireResponse } from "../util";
import type { ContainerKekWireLevel } from "./containers/container";
import type { HeldDirectoryPayloads } from "./policyEvidenceWire";
import type { PrincipalStatePayloadResponse } from "./principalSnapshot";
import type { ProjectionPolicyEvidenceWireResponse } from "./projectionPolicyEvidence";

type ServedBundle = ServedAccessManifestBundleWireResponse;

export interface HeldKekLevelUsed {
  readonly levelDigest: string;
  readonly level: ContainerKekWireLevel;
}

export interface HeldDirectoryUsed {
  readonly stateHash: string;
  readonly payload: PrincipalStatePayloadResponse;
}

// The held citations each decoded projection took from the caller rather than
// from the response, exactly as the caller held them.
const heldBundlesByProjection = new WeakMap<object, readonly ServedBundle[]>();
const heldKekLevelsByProjection = new WeakMap<
  object,
  readonly HeldKekLevelUsed[]
>();
const heldDirectoriesByProjection = new WeakMap<
  object,
  readonly HeldDirectoryUsed[]
>();

export function heldBundlesUsedBy(projection: object): readonly ServedBundle[] {
  return heldBundlesByProjection.get(projection) ?? [];
}

export function heldKekLevelsUsedBy(
  projection: object,
): readonly HeldKekLevelUsed[] {
  return heldKekLevelsByProjection.get(projection) ?? [];
}

export function heldDirectoriesUsedBy(
  projection: object,
): readonly HeldDirectoryUsed[] {
  return heldDirectoriesByProjection.get(projection) ?? [];
}

const rejectedProjections = new WeakSet<object>();
const decodedOrigins = new WeakMap<object, object>();

function stringFieldsIn(
  value: unknown,
  field: string,
  found = new Set<string>(),
): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) stringFieldsIn(item, field, found);
  } else if (typeof value === "object" && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      if (key === field && typeof child === "string") found.add(child);
      else stringFieldsIn(child, field, found);
    }
  }
  return found;
}

/**
 * Carries a decoded projection's held citations to a projection built from it,
 * so a refusal of the derived one drops those rows and refuses the decoded
 * projection a cache holds.
 */
export function deriveDecodedProjection<T extends object>(
  from: object,
  to: T,
): T {
  const held = heldBundlesByProjection.get(from);
  if (held) {
    const carried = stringFieldsIn(to, "manifestHash");
    const kept = held.filter((bundle) => carried.has(bundle.manifestHash));
    if (kept.length > 0) heldBundlesByProjection.set(to, kept);
  }
  const heldLevels = heldKekLevelsByProjection.get(from);
  if (heldLevels) {
    const carriedEpochs = stringFieldsIn(to, "containerKeyEpochId");
    const kept = heldLevels.filter((entry) =>
      carriedEpochs.has(entry.level.containerKeyEpochId),
    );
    if (kept.length > 0) heldKekLevelsByProjection.set(to, kept);
  }
  const heldDirs = heldDirectoriesByProjection.get(from);
  if (heldDirs) {
    const carriedStates = stringFieldsIn(to, "stateHash");
    const kept = heldDirs.filter((entry) => carriedStates.has(entry.stateHash));
    if (kept.length > 0) heldDirectoriesByProjection.set(to, kept);
  }
  decodedOrigins.set(to, decodedOrigins.get(from) ?? from);
  return to;
}

const rejectedHeldBytes = new Set<string>();
const MAX_REJECTED_HELD_BUNDLES = 64;

function heldByteKeys(projection: object): string[] {
  return [
    ...heldBundlesUsedBy(projection).map((b) => `b:${JSON.stringify(b)}`),
    ...heldKekLevelsUsedBy(projection).map((l) => `k:${l.levelDigest}`),
    ...heldDirectoriesUsedBy(projection).map((d) => `d:${d.stateHash}`),
  ];
}

/** Marks a decoded projection refused, so no cache serves it again. */
export function rejectDecodedProjection(projection: object): void {
  rejectedProjections.add(projection);
  const origin = decodedOrigins.get(projection);
  if (origin) rejectedProjections.add(origin);
  for (const key of heldByteKeys(projection)) {
    rejectedHeldBytes.add(key);
    if (rejectedHeldBytes.size > MAX_REJECTED_HELD_BUNDLES) {
      const [oldest] = rejectedHeldBytes;
      if (oldest !== undefined) rejectedHeldBytes.delete(oldest);
    }
  }
}

/**
 * A projection whose held citations just verified: those bytes are good again
 * for every other projection rebuilt from them.
 */
export function acceptDecodedProjection(projection: object): void {
  if (rejectedHeldBytes.size === 0) return;
  for (const key of heldByteKeys(projection)) rejectedHeldBytes.delete(key);
}

export function isRejectedDecodedProjection(projection: unknown): boolean {
  if (typeof projection !== "object" || projection === null) return false;
  const origin = decodedOrigins.get(projection);
  return (
    rejectedProjections.has(projection) ||
    (origin !== undefined && rejectedProjections.has(origin)) ||
    (rejectedHeldBytes.size > 0 &&
      heldByteKeys(projection).some((key) => rejectedHeldBytes.has(key)))
  );
}

export function collectUsedDirectories(
  evidence: ProjectionPolicyEvidenceWireResponse,
  heldDirectories: HeldDirectoryPayloads,
): HeldDirectoryUsed[] {
  const byHash = new Map<string, PrincipalStatePayloadResponse>();
  for (const entry of evidence.organizationPayloads) {
    if (entry.payload !== null) continue;
    const held = heldDirectories.get(entry.reference.stateHash);
    if (held) byHash.set(entry.reference.stateHash, held);
  }
  return [...byHash.entries()].map(([stateHash, payload]) => ({
    stateHash,
    payload,
  }));
}

/** The cited hashes that the response left out because the caller holds them. */
export function omittedIntersection(
  omittedSet: ReadonlySet<string>,
  cited: readonly unknown[],
): string[] {
  const matched = new Set<string>();
  for (const hash of cited) {
    if (typeof hash === "string" && omittedSet.has(hash)) matched.add(hash);
  }
  return [...matched];
}

export function withHeldCitations<T extends object>(
  projection: T,
  omittedBundles: readonly string[],
  held: ReadonlyMap<string, ServedBundle>,
  usedLevels: ReadonlyMap<string, ContainerKekWireLevel>,
  usedDirectories: readonly HeldDirectoryUsed[],
): T {
  const used = omittedBundles.flatMap((hash) => {
    const bundle = held.get(hash);
    return bundle ? [bundle] : [];
  });
  if (used.length > 0) heldBundlesByProjection.set(projection, used);
  if (usedLevels.size > 0) {
    heldKekLevelsByProjection.set(
      projection,
      [...usedLevels.entries()].map(([levelDigest, level]) => ({
        levelDigest,
        level,
      })),
    );
  }
  if (usedDirectories.length > 0) {
    heldDirectoriesByProjection.set(projection, usedDirectories);
  }
  return projection;
}
