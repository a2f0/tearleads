import {
  KeyingVerificationError,
  type PrincipalPolicyAuthorization,
  readKeyingCanonicalJson,
  type VerifiedAccessManifestSnapshot,
  type VerifiedContainerAccessManifest,
  type VerifiedDocumentLinkSetManifest,
  type VerifiedDocumentLinkSetSnapshot,
  verifyDocumentLinkSetSnapshot,
} from "@tearleads/crypto";
import type {
  AccessManifestBundleWireResponse,
  DocumentPurgeProofResponse,
} from "@tearleads/validators/response";
import { ProjectionDependencyUnavailableError } from "../../shared/dependencyUnavailable";
import {
  addBundleByHash,
  assertCanonicalEqual,
  verifyAccessEventBundle,
} from "../checkpoints/bundleVerification";
import {
  observeAccessManifestCheckpoints,
  type ProjectionCheckpointContext,
} from "../checkpoints/checkpointContext";
import { loadManifestCheckpointVerification } from "../checkpoints/manifestCheckpointVerification";
import { collectDocumentManifestFloorHashes } from "../document/documentDependencyPaths";
import { verifyDocumentManifestBundle } from "../document/documentManifestVerification";
import { readAccessManifest, readDocumentAccessEventBody } from "../readers";
import type { PrincipalPolicyCache, ProjectionUserKeyResolver } from "../types";

async function verifyPinnedChainEndpoint(input: {
  readonly bundle: AccessManifestBundleWireResponse;
  readonly checkpointContext: ProjectionCheckpointContext;
}): Promise<VerifiedDocumentLinkSetSnapshot> {
  const manifest = readAccessManifest(
    input.bundle.manifest,
    "Document purge predecessor endpoint manifest",
  );
  const checkpointVerification = await loadManifestCheckpointVerification({
    current: manifest,
    execSql: input.checkpointContext.execSql,
    localCheckpoints: input.checkpointContext.localCheckpoints,
    verifiedManifests: new Map(),
  });
  const localCheckpoint = checkpointVerification.localCheckpoint;
  if (!localCheckpoint) {
    throw new ProjectionDependencyUnavailableError(
      "Document purge history needs a local checkpoint or signed genesis",
    );
  }
  if (
    localCheckpoint.epoch !== manifest.epoch ||
    localCheckpoint.manifestHash !== input.bundle.manifestHash
  ) {
    throw new KeyingVerificationError(
      localCheckpoint.epoch > manifest.epoch ? "rollback" : "stale_predecessor",
      "Document purge predecessor chain does not start at the local checkpoint",
    );
  }
  const verified = await verifyDocumentLinkSetSnapshot({
    ...checkpointVerification,
    expectedManifestHash: input.bundle.manifestHash,
    manifest,
    state: input.bundle.state,
  });
  if (!verified.ok) throw verified.error;
  assertCanonicalEqual({
    actual: input.bundle.state,
    expected: readKeyingCanonicalJson(
      verified.value.state,
      "Document purge predecessor endpoint state",
    ),
    label: "Document purge predecessor endpoint state",
  });
  return verified.value;
}

async function recordSnapshotContainerEvidence(input: {
  readonly bundle: AccessManifestBundleWireResponse;
  readonly containerPathByManifestHash: ReadonlyMap<
    string,
    readonly VerifiedContainerAccessManifest[]
  >;
  readonly manifest: VerifiedDocumentLinkSetSnapshot;
  readonly resolveUserKey: ProjectionUserKeyResolver;
  readonly usedContainerManifests?:
    | Map<string, VerifiedContainerAccessManifest>
    | undefined;
}): Promise<string[]> {
  const event = await verifyAccessEventBundle({
    bundle: input.bundle,
    label: "Document purge manifest snapshot",
    resolveUserKey: input.resolveUserKey,
  });
  if (event.eventHash !== input.manifest.manifest.eventHash) {
    throw new KeyingVerificationError(
      "hash_mismatch",
      "Document purge manifest snapshot event is not bound to its manifest",
    );
  }
  const body = readDocumentAccessEventBody(
    event.body,
    "Document purge manifest snapshot event body",
  );
  const manifestHashes = [
    ...event.event.dependencyManifestHashes,
    body.containerManifestHash,
  ];
  if (input.usedContainerManifests) {
    for (const manifestHash of manifestHashes) {
      for (const containerManifest of input.containerPathByManifestHash.get(
        manifestHash,
      ) ?? []) {
        input.usedContainerManifests.set(
          containerManifest.manifestHash,
          containerManifest,
        );
      }
    }
  }
  // Snapshot/checkpoint endpoints intentionally truncate earlier predecessors
  // already verified by this device when the local checkpoint was recorded;
  // floors on this path therefore anchor at the pinned snapshot's citations.
  return [...event.event.dependencyManifestHashes];
}

function buildFloorMapFromHashes(input: {
  readonly containerPathByManifestHash: ReadonlyMap<
    string,
    readonly VerifiedContainerAccessManifest[]
  >;
  readonly floorHashes: readonly string[];
}): Map<string, VerifiedContainerAccessManifest> {
  const manifestsByHash = new Map<string, VerifiedContainerAccessManifest>();
  for (const path of input.containerPathByManifestHash.values()) {
    for (const manifest of path) {
      manifestsByHash.set(manifest.manifestHash, manifest);
    }
  }
  const floors = new Map<string, VerifiedContainerAccessManifest>();
  for (const hash of input.floorHashes) {
    const head = manifestsByHash.get(hash);
    if (!head) {
      throw new KeyingVerificationError(
        "missing_dependency",
        `Document purge checkpoint endpoint is missing container manifest ${hash} required for lineage floors`,
      );
    }
    floors.set(head.state.containerId, head);
  }
  return floors;
}

async function verifyPurgeChainEndpoint(
  input: Parameters<typeof verifySignedPurgeDocumentManifestChain>[0] & {
    readonly endpoint: AccessManifestBundleWireResponse;
    readonly bundlesByHash: ReadonlyMap<
      string,
      AccessManifestBundleWireResponse
    >;
    readonly floorsByDocumentHash: Map<
      string,
      Map<string, VerifiedContainerAccessManifest>
    >;
    readonly verifiedByHash: Map<string, VerifiedDocumentLinkSetManifest>;
  },
): Promise<VerifiedDocumentLinkSetSnapshot | null> {
  const endpointManifest = readAccessManifest(
    input.endpoint.manifest,
    "Document purge chain endpoint",
  );
  if (endpointManifest.previousManifestHash === null) {
    await verifyDocumentManifestBundle({
      ...input,
      authorizationMembership: "referenced",
      bundle: input.endpoint,
      enforceLocalCheckpoint: false,
      label: "Document purge genesis",
      requireAuthorizationEvidence: true,
    });
    return null;
  }
  if (!input.enforceLocalCheckpoints) {
    throw new KeyingVerificationError(
      "missing_dependency",
      "Initial document purge history does not reach signed genesis",
    );
  }
  return verifyPinnedChainEndpoint({
    bundle: input.endpoint,
    checkpointContext: input.checkpointContext,
  });
}

function indexPurgeManifestBundles(
  proof: DocumentPurgeProofResponse,
): Map<string, AccessManifestBundleWireResponse> {
  const bundlesByHash = new Map<string, AccessManifestBundleWireResponse>();
  addBundleByHash(
    bundlesByHash,
    proof.documentManifest,
    "Document purge manifest",
  );
  for (const [index, bundle] of proof.documentManifestPredecessors.entries()) {
    addBundleByHash(
      bundlesByHash,
      bundle,
      `Document purge predecessor[${index}]`,
    );
  }
  return bundlesByHash;
}

async function seedPinnedEndpointFloors(input: {
  readonly containerPathByManifestHash: ReadonlyMap<
    string,
    readonly VerifiedContainerAccessManifest[]
  >;
  readonly endpoint: AccessManifestBundleWireResponse;
  readonly floorsByDocumentHash: Map<
    string,
    Map<string, VerifiedContainerAccessManifest>
  >;
  readonly resolveUserKey: ProjectionUserKeyResolver;
  readonly trustedPredecessorByHash: Map<
    string,
    VerifiedDocumentLinkSetSnapshot
  >;
  readonly usedContainerManifests?:
    | Map<string, VerifiedContainerAccessManifest>
    | undefined;
  readonly verifiedEndpoint: VerifiedDocumentLinkSetSnapshot;
}): Promise<void> {
  input.trustedPredecessorByHash.set(
    input.verifiedEndpoint.manifestHash,
    input.verifiedEndpoint,
  );
  // Seed container floors from the authenticated checkpoint endpoint's own
  // citations so successors after the local checkpoint cannot regress them.
  const endpointFloorHashes = await recordSnapshotContainerEvidence({
    bundle: input.endpoint,
    containerPathByManifestHash: input.containerPathByManifestHash,
    manifest: input.verifiedEndpoint,
    resolveUserKey: input.resolveUserKey,
    usedContainerManifests: input.usedContainerManifests,
  });
  input.floorsByDocumentHash.set(
    input.verifiedEndpoint.manifestHash,
    buildFloorMapFromHashes({
      containerPathByManifestHash: input.containerPathByManifestHash,
      floorHashes: endpointFloorHashes,
    }),
  );
}

async function verifySignedPurgeDocumentManifestChain(input: {
  readonly authorizationEvidence: readonly PrincipalPolicyAuthorization[];
  readonly checkpointContext: ProjectionCheckpointContext;
  readonly containerPathByManifestHash: ReadonlyMap<
    string,
    readonly VerifiedContainerAccessManifest[]
  >;
  readonly enforceLocalCheckpoints: boolean;
  readonly principalPolicyCache: PrincipalPolicyCache;
  readonly proof: DocumentPurgeProofResponse;
  readonly resolveUserKey: ProjectionUserKeyResolver;
  readonly usedContainerManifests?:
    | Map<string, VerifiedContainerAccessManifest>
    | undefined;
}): Promise<{
  readonly documentManifest: VerifiedDocumentLinkSetManifest;
  readonly floorManifestHashes: string[];
}> {
  const bundlesByHash = indexPurgeManifestBundles(input.proof);

  const endpoint =
    input.proof.documentManifestPredecessors.at(-1) ??
    input.proof.documentManifest;
  const verifiedByHash = new Map<string, VerifiedDocumentLinkSetManifest>();
  const floorsByDocumentHash = new Map<
    string,
    Map<string, VerifiedContainerAccessManifest>
  >();
  const trustedPredecessorByHash = new Map<
    string,
    VerifiedDocumentLinkSetSnapshot
  >();
  const verifiedEndpoint = await verifyPurgeChainEndpoint({
    ...input,
    endpoint,
    bundlesByHash,
    floorsByDocumentHash,
    verifiedByHash,
  });
  if (verifiedEndpoint) {
    await seedPinnedEndpointFloors({
      containerPathByManifestHash: input.containerPathByManifestHash,
      endpoint,
      floorsByDocumentHash,
      resolveUserKey: input.resolveUserKey,
      trustedPredecessorByHash,
      usedContainerManifests: input.usedContainerManifests,
      verifiedEndpoint,
    });
  }

  const verificationInput = {
    ...input,
    authorizationMembership: "referenced" as const,
    bundlesByHash,
    floorsByDocumentHash,
    requireAuthorizationEvidence: true,
    trustedPredecessorByHash,
    verifiedByHash,
  };
  for (
    let index = input.proof.documentManifestPredecessors.length - 2;
    index >= 0;
    index -= 1
  ) {
    const bundle = input.proof.documentManifestPredecessors[index];
    if (!bundle) {
      throw new KeyingVerificationError(
        "missing_dependency",
        `Document purge predecessor[${index}] is missing`,
      );
    }
    await verifyDocumentManifestBundle({
      ...verificationInput,
      bundle,
      enforceLocalCheckpoint: false,
      label: `Document purge predecessor[${index}]`,
    });
  }
  const head = await verifyDocumentManifestBundle({
    ...verificationInput,
    bundle: input.proof.documentManifest,
    enforceLocalCheckpoint: input.enforceLocalCheckpoints,
    label: "Document purge manifest",
  });
  observeAccessManifestCheckpoints(input.checkpointContext, {
    verifiedHeads: [head],
    verifiedManifests: [...verifiedByHash.values()],
  });
  const headFloors = floorsByDocumentHash.get(head.manifestHash);
  return {
    documentManifest: head,
    floorManifestHashes: headFloors
      ? [...headFloors.values()].map((manifest) => manifest.manifestHash)
      : collectDocumentManifestFloorHashes({
          headManifest: head,
          trustedPredecessorByHash,
          verifiedByHash,
        }),
  };
}

export async function verifyPurgeDocumentManifest(input: {
  readonly authorizationEvidence: readonly PrincipalPolicyAuthorization[];
  readonly checkpointContext: ProjectionCheckpointContext;
  readonly containerPathByManifestHash: ReadonlyMap<
    string,
    readonly VerifiedContainerAccessManifest[]
  >;
  readonly enforceLocalCheckpoints: boolean;
  readonly principalPolicyCache: PrincipalPolicyCache;
  readonly proof: DocumentPurgeProofResponse;
  readonly resolveUserKey: ProjectionUserKeyResolver;
  readonly usedContainerManifests?:
    | Map<string, VerifiedContainerAccessManifest>
    | undefined;
}): Promise<{
  readonly documentManifest:
    | VerifiedDocumentLinkSetManifest
    | VerifiedDocumentLinkSetSnapshot;
  readonly floorManifestHashes: string[];
}> {
  const verifiedByHash = new Map<string, VerifiedAccessManifestSnapshot>();
  const manifest = readAccessManifest(
    input.proof.documentManifest.manifest,
    "Document purge manifest snapshot",
  );
  const checkpointVerification = input.enforceLocalCheckpoints
    ? await loadManifestCheckpointVerification({
        current: manifest,
        execSql: input.checkpointContext.execSql,
        localCheckpoints: input.checkpointContext.localCheckpoints,
        verifiedManifests: verifiedByHash,
      })
    : undefined;
  const localCheckpoint = checkpointVerification?.localCheckpoint;
  const isPinnedHead =
    localCheckpoint?.epoch === manifest.epoch &&
    localCheckpoint.manifestHash === input.proof.documentManifest.manifestHash;
  // Baseline inspection may read a hash-only snapshot. Committing a purge
  // requires an exact existing pin or verified signed transitions from
  // that pin (or signed genesis for a fresh device).
  if (
    input.proof.documentManifestPredecessors.length > 0 ||
    (input.enforceLocalCheckpoints && !isPinnedHead)
  ) {
    return verifySignedPurgeDocumentManifestChain(input);
  }
  const verified = await verifyDocumentLinkSetSnapshot({
    ...(checkpointVerification ?? {}),
    expectedManifestHash: input.proof.documentManifest.manifestHash,
    manifest,
    state: input.proof.documentManifest.state,
  });
  if (!verified.ok) throw verified.error;
  const documentManifest = verified.value;
  const floorManifestHashes = await recordSnapshotContainerEvidence({
    bundle: input.proof.documentManifest,
    containerPathByManifestHash: input.containerPathByManifestHash,
    manifest: documentManifest,
    resolveUserKey: input.resolveUserKey,
    usedContainerManifests: input.usedContainerManifests,
  });
  observeAccessManifestCheckpoints(input.checkpointContext, {
    verifiedHeads: [documentManifest],
    verifiedManifests: [...verifiedByHash.values()],
  });
  return { documentManifest, floorManifestHashes };
}
