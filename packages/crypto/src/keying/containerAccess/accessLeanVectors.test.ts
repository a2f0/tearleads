import { expect, test } from "bun:test";
import { join } from "node:path";
import { sha256 } from "../../primitives/hashClient";
import { bytesToHex } from "../../primitives/hex";
import { makeVerifiedAccessEvent } from "../access/accessEventTypes";
import { makeVerifiedAccessManifestSnapshot } from "../access/accessManifestSnapshotTypes";
import { verifyAccessManifestLocalCheckpoint } from "../access/checkpoints";
import { parentLineageEvidence } from "../containerKek/containerKekLineageEvidence";
import { makeVerifiedContainerKekState } from "../containerKek/containerKekTypes";
import { KeyingVerificationError } from "../core/verificationError";
import {
  type ContainerAccessLevel,
  type ContainerAccessManifestState,
  type ContainerDirectGrant,
  makeVerifiedContainerAccessManifest,
  type VerifiedContainerAccessManifest,
} from "./containerAccessTypes";
import { resolveContainerStatePathUserAccessLevel } from "./containerPathAccess";

/**
 * Replays the Lean model's access-algebra vectors (Gate F4 of #2682) through
 * `@tearleads/crypto`'s path-access resolver and local-checkpoint verifier
 * (which delegates to the Rust core). Rust replays the same fixture directly
 * through `resolve_container_path_user_access_level`,
 * `check_access_manifest_local_checkpoint`, and `historical_binding`.
 * Regenerate the fixture with `bun run generate:protocol-proof-vectors`.
 */

const FIXTURE_PATH = join(
  import.meta.dir,
  "../../../../../formal/lean/vectors/access.json",
);

const TARGET_USER = "user-lean-target";
const OTHER_USER = "user-lean-other";

interface DirectGrantVector {
  readonly reaches: boolean;
  readonly level: ContainerAccessLevel;
}

interface PathAccessVector {
  readonly label: string;
  readonly path: readonly (readonly DirectGrantVector[])[];
  readonly expect: ContainerAccessLevel | null;
}

interface CheckpointSpec {
  readonly objectId: number;
  readonly orgId: number;
  readonly epoch: number;
  readonly manifestHash: number;
}

interface LinkSpec extends CheckpointSpec {
  readonly previousManifestHash: number;
}

interface CheckpointVector {
  readonly label: string;
  readonly checkpoint: CheckpointSpec;
  readonly predecessors: readonly LinkSpec[];
  readonly current: LinkSpec;
  readonly expect: string;
}

interface LineageVector {
  readonly label: string;
  readonly epochs: readonly (number | null)[];
  readonly expect: string;
}

interface AccessVectorFixture {
  readonly pathAccess: readonly PathAccessVector[];
  readonly checkpoint: readonly CheckpointVector[];
  readonly lineage: readonly LineageVector[];
}

let fixturePromise: Promise<AccessVectorFixture> | undefined;
function fixture(): Promise<AccessVectorFixture> {
  fixturePromise ??= Bun.file(FIXTURE_PATH).json();
  return fixturePromise;
}

const HASH_CACHE = new Map<number, string>();
function leanHash(tag: number): string {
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

test("the Lean access vectors cover every modeled outcome", async () => {
  const { pathAccess, checkpoint, lineage } = await fixture();
  expect(new Set(pathAccess.map((vector) => vector.expect ?? "null"))).toEqual(
    new Set(["null", "read", "write", "admin"]),
  );
  expect(new Set(checkpoint.map((vector) => vector.expect))).toEqual(
    new Set([
      "ok",
      "object_mismatch",
      "rollback",
      "equivocation",
      "stale_predecessor",
    ]),
  );
  expect(new Set(lineage.map((vector) => vector.expect))).toEqual(
    new Set(["ok", "key_epoch_reuse"]),
  );
});

test("path access resolver matches every Lean Gate F4 vector", async () => {
  const { pathAccess } = await fixture();
  const placeholderHash = leanHash(999);
  const mismatches: string[] = [];

  for (const vector of pathAccess) {
    const states: ContainerAccessManifestState[] = [];
    let parentContainerId: string | null = null;
    let parentManifestHash: string | null = null;

    for (let depth = 0; depth < vector.path.length; depth += 1) {
      const grants = vector.path[depth] ?? [];
      const containerId = `container-${depth}`;
      const manifestHash = leanHash(depth + 1);
      const directGrants: ContainerDirectGrant[] = grants.map((grant) => ({
        subjectType: "user",
        subjectId: grant.reaches ? TARGET_USER : OTHER_USER,
        accessLevel: grant.level,
      }));
      states.push({
        version: 1,
        containerId,
        organizationId: "org-1",
        epoch: 1,
        previousManifestHash: null,
        eventHash: placeholderHash,
        parentContainerId,
        parentManifestHash,
        metadataDocumentId: `doc-${depth}`,
        systemSlot: null,
        containerKeyEpochId: null,
        containerKeyPublicKey: null,
        directGrants,
        referencedPrincipalHeads: [],
        referencedUserDeviceHeads: [],
      });
      parentContainerId = containerId;
      parentManifestHash = manifestHash;
    }

    const actual = resolveContainerStatePathUserAccessLevel({
      states,
      principalPolicies: [],
      userId: TARGET_USER,
    });
    if (actual !== vector.expect) {
      mismatches.push(
        `${vector.label}: expected ${String(vector.expect)}, got ${String(actual)}`,
      );
    }
  }

  expect(mismatches).toEqual([]);
});

test("local checkpoint verifier matches every Lean Gate F4 vector", async () => {
  const { checkpoint } = await fixture();
  const placeholderHash = leanHash(999);
  const mismatches: string[] = [];

  for (const vector of checkpoint) {
    const cp = vector.checkpoint;
    const localCheckpoint = {
      objectKind: "container" as const,
      objectId: `container-${cp.objectId}`,
      organizationId: `org-${cp.orgId}`,
      epoch: cp.epoch,
      manifestHash: leanHash(cp.manifestHash),
    };

    const checkpointPredecessors = vector.predecessors.map((link) => {
      const manifestHash = leanHash(link.manifestHash);
      const previousManifestHash = leanHash(link.previousManifestHash);
      const objectId = `container-${link.objectId}`;
      const organizationId = `org-${link.orgId}`;
      return makeVerifiedAccessManifestSnapshot({
        manifestHash,
        checkpoint: {
          objectKind: "container",
          objectId,
          organizationId,
          epoch: link.epoch,
          manifestHash,
        },
        manifest: {
          version: 1,
          objectKind: "container",
          objectId,
          organizationId,
          epoch: link.epoch,
          previousManifestHash,
          eventHash: placeholderHash,
          structuralHash: placeholderHash,
          grantRoot: placeholderHash,
          referencedPrincipalHeads: [],
          referencedUserDeviceHeads: [],
          keyTargetHash: placeholderHash,
        },
      });
    });

    const current = {
      objectKind: "container" as const,
      objectId: `container-${vector.current.objectId}`,
      organizationId: `org-${vector.current.orgId}`,
      epoch: vector.current.epoch,
      manifestHash: leanHash(vector.current.manifestHash),
      previousManifestHash: leanHash(vector.current.previousManifestHash),
    };

    let actual = "ok";
    try {
      verifyAccessManifestLocalCheckpoint({
        current,
        localCheckpoint,
        checkpointPredecessors,
      });
    } catch (error) {
      actual =
        error instanceof KeyingVerificationError ? error.code : "unexpected";
    }

    if (actual !== vector.expect) {
      mismatches.push(
        `${vector.label}: expected ${vector.expect}, got ${actual}`,
      );
    }
  }

  expect(mismatches).toEqual([]);
});

test("KEK parent lineage evidence flags epoch reuse on every Lean Gate F4 vector", async () => {
  const { lineage } = await fixture();
  const placeholderHash = leanHash(999);
  const mismatches: string[] = [];

  for (const vector of lineage) {
    const manifests: VerifiedContainerAccessManifest[] = [];
    const byHash = new Map<unknown, VerifiedContainerAccessManifest>();
    let previousManifestHash: string | null = null;
    let lastEpochId = `ckek_v1_${leanHash(0)}`;

    for (let index = 0; index < vector.epochs.length; index += 1) {
      const epochNum = vector.epochs[index] ?? null;
      const manifestHash = leanHash(index + 1);
      const epochId =
        epochNum === null ? null : `ckek_v1_${leanHash(epochNum)}`;
      if (epochId !== null) {
        lastEpochId = epochId;
      }
      const event = makeVerifiedAccessEvent({
        eventHash: placeholderHash,
        body: {},
        event: {
          version: 1,
          eventId: `event-${index + 1}`,
          eventType: index === 0 ? "container.create" : "container.grant",
          objectKind: "container",
          objectId: "parent-1",
          organizationId: "org-1",
          previousManifestHash,
          dependencyManifestHashes: [],
          bodyHash: placeholderHash,
          signerUserId: TARGET_USER,
          signerDeviceId: "device-1",
          signerKeyFingerprint: placeholderHash,
          signedAt: "2026-01-01T00:00:00.000Z",
          signature: "AAAA",
        },
      });
      const verified = makeVerifiedContainerAccessManifest({
        manifestHash,
        event,
        checkpoint: {
          objectKind: "container",
          objectId: "parent-1",
          organizationId: "org-1",
          epoch: index + 1,
          manifestHash,
        },
        manifest: {
          version: 1,
          objectKind: "container",
          objectId: "parent-1",
          organizationId: "org-1",
          epoch: index + 1,
          previousManifestHash,
          eventHash: placeholderHash,
          structuralHash: placeholderHash,
          grantRoot: placeholderHash,
          referencedPrincipalHeads: [],
          referencedUserDeviceHeads: [],
          keyTargetHash: placeholderHash,
        },
        state: {
          version: 1,
          containerId: "parent-1",
          organizationId: "org-1",
          epoch: index + 1,
          previousManifestHash,
          eventHash: placeholderHash,
          parentContainerId: null,
          parentManifestHash: null,
          metadataDocumentId: "doc-parent",
          systemSlot: null,
          containerKeyEpochId: epochId,
          containerKeyPublicKey: null,
          directGrants: [],
          referencedPrincipalHeads: [],
          referencedUserDeviceHeads: [],
        },
      });
      manifests.push(verified);
      byHash.set(manifestHash, verified);
      previousManifestHash = manifestHash;
    }

    const headManifestHash = previousManifestHash ?? placeholderHash;
    const parent = makeVerifiedContainerKekState({
      containerId: "parent-1",
      accessManifestHash: headManifestHash,
      containerKeyEpochId: lastEpochId,
      containerKeyEpoch: 1,
      keyEpochHash: placeholderHash,
      parentContainerKeyEpochId: null,
      keyTargetHash: placeholderHash,
      recipientTargets: [],
      wraps: [],
      keyEpoch: {
        id: lastEpochId,
        containerId: "parent-1",
        keyEpoch: 1,
        accessManifestHash: headManifestHash,
        createdByManifestHash: headManifestHash,
        createdByEventHash: placeholderHash,
        parentContainerKeyEpochId: null,
      },
    });

    const evidence = parentLineageEvidence({
      parent,
      parentManifestHistory: manifests,
      pinnedEpochId: `ckek_v1_${leanHash(9999)}`,
      parents: () => byHash,
    });
    const encodedEpochs =
      typeof evidence === "object" &&
      evidence !== null &&
      "epochs" in evidence &&
      Array.isArray(evidence.epochs)
        ? evidence.epochs
        : null;
    if (encodedEpochs === null) {
      mismatches.push(`${vector.label}: missing encoded epochs`);
      continue;
    }
    const hasReturnedEpoch = encodedEpochs.some((entry) =>
      Array.isArray(entry),
    );
    const actual = hasReturnedEpoch ? "key_epoch_reuse" : "ok";
    if (actual !== vector.expect) {
      mismatches.push(
        `${vector.label}: expected ${vector.expect}, got ${actual}`,
      );
    }
  }

  expect(mismatches).toEqual([]);
});
