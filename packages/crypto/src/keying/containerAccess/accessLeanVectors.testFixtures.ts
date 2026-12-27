import { join } from "node:path";
import { sha256 } from "../../primitives/hashClient";
import { bytesToHex } from "../../primitives/hex";
import { makeVerifiedAccessEvent } from "../access/accessEventTypes";
import {
  type ContainerAccessLevel,
  type ContainerDirectGrant,
  makeVerifiedContainerAccessManifest,
  type VerifiedContainerAccessManifest,
} from "./containerAccessTypes";
import { KEY_1 } from "./containerAccessVectors.testFixtures";

const FIXTURE_PATH = join(
  import.meta.dir,
  "../../../../../formal/lean/vectors/access.json",
);

export const TARGET_USER = "user-lean-target";
export const OTHER_USER = "user-lean-other";

export interface DirectGrantVector {
  readonly reaches: boolean;
  readonly level: ContainerAccessLevel;
}

export interface PathAccessVector {
  readonly label: string;
  readonly path: readonly (readonly DirectGrantVector[])[];
  readonly expect: ContainerAccessLevel | null;
}

export interface CheckpointSpec {
  readonly objectId: number;
  readonly orgId: number;
  readonly epoch: number;
  readonly manifestHash: number;
}

export interface LinkSpec extends CheckpointSpec {
  readonly previousManifestHash: number;
}

export interface CheckpointVector {
  readonly label: string;
  readonly checkpoint: CheckpointSpec;
  readonly predecessors: readonly LinkSpec[];
  readonly current: LinkSpec;
  readonly expect: string;
}

export interface LineageVector {
  readonly label: string;
  readonly epochs: readonly (number | null)[];
  readonly expect: string;
}

export interface PathNodeVector {
  readonly containerId: number;
  readonly orgId: number;
  readonly manifestHash: number;
  readonly parentContainerId: number | null;
  readonly parentManifestHash: number | null;
  readonly grants: readonly DirectGrantVector[];
}

export interface PathIntegrityVector {
  readonly label: string;
  readonly path: readonly PathNodeVector[];
  readonly minimum: ContainerAccessLevel;
  readonly expectIntegrity: string;
  readonly expectRequire: string;
}

export interface AccessVectorFixture {
  readonly pathAccess: readonly PathAccessVector[];
  readonly pathIntegrity: readonly PathIntegrityVector[];
  readonly checkpoint: readonly CheckpointVector[];
  readonly lineage: readonly LineageVector[];
}

let fixturePromise: Promise<AccessVectorFixture> | undefined;
export function accessFixture(): Promise<AccessVectorFixture> {
  fixturePromise ??= Bun.file(FIXTURE_PATH).json();
  return fixturePromise;
}

const HASH_CACHE = new Map<number, string>();
export function leanHash(tag: number): string {
  const cached = HASH_CACHE.get(tag);
  if (cached !== undefined) {
    return cached;
  }
  const digest = bytesToHex(
    sha256(new TextEncoder().encode(`lean-access-hash-${tag}`)),
  );
  HASH_CACHE.set(tag, digest);
  return digest;
}

export function makeContainerManifest(input: {
  readonly containerId: string;
  readonly organizationId?: string;
  readonly epoch?: number;
  readonly eventId: string;
  readonly eventType?: "container.create" | "container.rekey";
  readonly manifestHash: string;
  readonly eventHash: string;
  readonly previousManifestHash?: string | null;
  readonly parentContainerId?: string | null;
  readonly parentManifestHash?: string | null;
  readonly dependencyManifestHashes?: string[];
  readonly containerKeyEpochId?: string | null;
  readonly directGrants?: readonly ContainerDirectGrant[];
  readonly placeholderHash: string;
}): VerifiedContainerAccessManifest {
  const organizationId = input.organizationId ?? "org-1";
  const epoch = input.epoch ?? 1;
  const eventType = input.eventType ?? "container.create";
  const previousManifestHash = input.previousManifestHash ?? null;
  const parentContainerId = input.parentContainerId ?? null;
  const parentManifestHash = input.parentManifestHash ?? null;
  const dependencyManifestHashes = input.dependencyManifestHashes ?? [];
  const containerKeyEpochId = input.containerKeyEpochId ?? null;
  const shared = {
    version: 1 as const,
    organizationId,
    epoch,
    previousManifestHash,
    eventHash: input.eventHash,
    referencedPrincipalHeads: [],
    referencedUserDeviceHeads: [],
  };
  const event = makeVerifiedAccessEvent({
    eventHash: input.eventHash,
    body: {},
    event: {
      version: 1,
      eventId: input.eventId,
      eventType,
      objectKind: "container",
      objectId: input.containerId,
      organizationId,
      previousManifestHash,
      dependencyManifestHashes,
      bodyHash: input.placeholderHash,
      signerUserId: TARGET_USER,
      signerDeviceId: "device-1",
      signerKeyFingerprint: input.placeholderHash,
      signedAt: "2026-01-01T00:00:00.000Z",
      signature: "AAAA",
    },
  });
  return makeVerifiedContainerAccessManifest({
    manifestHash: input.manifestHash,
    event,
    checkpoint: {
      objectKind: "container",
      objectId: input.containerId,
      organizationId,
      epoch,
      manifestHash: input.manifestHash,
    },
    manifest: {
      ...shared,
      objectKind: "container",
      objectId: input.containerId,
      structuralHash: input.placeholderHash,
      grantRoot: input.placeholderHash,
      keyTargetHash: input.placeholderHash,
    },
    state: {
      ...shared,
      containerId: input.containerId,
      parentContainerId,
      parentManifestHash,
      metadataDocumentId: `doc-${input.containerId}`,
      systemSlot: null,
      containerKeyEpochId,
      containerKeyPublicKey: containerKeyEpochId === null ? null : KEY_1,
      directGrants: [...(input.directGrants ?? [])],
    },
  });
}
