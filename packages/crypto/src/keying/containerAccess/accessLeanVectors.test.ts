import { expect, test } from "bun:test";
import { makeVerifiedAccessManifestSnapshot } from "../access/accessManifestSnapshotTypes";
import { verifyAccessManifestLocalCheckpoint } from "../access/checkpoints";
import {
  computeContainerKeyEpochHash,
  verifyContainerKekState,
} from "../containerKek/containerKek";
import { computeContainerKekPublicCommitment } from "../containerKek/containerKekMaterial";
import { makeVerifiedContainerKekState } from "../containerKek/containerKekTypes";
import { KeyingVerificationError } from "../core/verificationError";
import {
  accessFixture,
  type DirectGrantVector,
  leanHash,
  makeContainerManifest,
  OTHER_USER,
  TARGET_USER,
} from "./accessLeanVectors.testFixtures";
import type {
  ContainerAccessManifestState,
  ContainerDirectGrant,
  VerifiedContainerAccessManifest,
} from "./containerAccessTypes";
import { KEY_1 } from "./containerAccessVectors.testFixtures";
import { assertContainerPathIntegrity } from "./containerParentAuthority";
import {
  requireContainerPathUserAccess,
  resolveContainerStatePathUserAccessLevel,
} from "./containerPathAccess";

/**
 * Replays the Lean model's access-algebra vectors (Gate F4 of #2682) through
 * `@tearleads/crypto`'s path-access resolver, local-checkpoint verifier, and
 * `verifyContainerKekState` (delegating checkpoint and KEK lineage checks to
 * the Rust core). Rust replays the same fixture directly through
 * `resolve_container_path_user_access_level`,
 * `check_access_manifest_local_checkpoint`, and `historical_binding`.
 * Regenerate the fixture with `bun run generate:protocol-proof-vectors`.
 */

const PLACEHOLDER_HASH = leanHash(999);

function mapDirectGrants(
  grants: readonly DirectGrantVector[],
): ContainerDirectGrant[] {
  return grants.map((grant) => ({
    subjectType: "user",
    subjectId: grant.reaches ? TARGET_USER : OTHER_USER,
    accessLevel: grant.level,
  }));
}

function guardOutcome(run: () => void): string {
  try {
    run();
    return "ok";
  } catch (error) {
    return error instanceof KeyingVerificationError ? error.code : "unexpected";
  }
}

async function assertVectorsMatch<T extends { readonly label: string }>(
  vectors: readonly T[],
  check: (vector: T) => Promise<string | null> | string | null,
): Promise<void> {
  const mismatches: string[] = [];
  for (const vector of vectors) {
    const mismatch = await check(vector);
    if (mismatch !== null) {
      mismatches.push(`${vector.label}: ${mismatch}`);
    }
  }
  expect(mismatches).toEqual([]);
}

test("the Lean access vectors cover every modeled outcome", async () => {
  const { pathAccess, pathIntegrity, checkpoint, lineage } =
    await accessFixture();
  expect(
    new Set<string>(pathAccess.map((vector) => vector.expect ?? "null")),
  ).toEqual(new Set(["null", "read", "write", "admin"]));
  expect(
    new Set(pathIntegrity.map((vector) => vector.expectIntegrity)),
  ).toEqual(new Set(["ok", "missing_dependency", "object_mismatch"]));
  expect(new Set(pathIntegrity.map((vector) => vector.expectRequire))).toEqual(
    new Set(["ok", "missing_dependency", "object_mismatch", "unauthorized"]),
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
  const { pathAccess } = await accessFixture();
  await assertVectorsMatch(pathAccess, (vector) => {
    const states: ContainerAccessManifestState[] = [];
    let parentContainerId: string | null = null;
    let parentManifestHash: string | null = null;

    for (let depth = 0; depth < vector.path.length; depth += 1) {
      const grants = vector.path[depth] ?? [];
      const containerId = `container-${depth}`;
      const manifestHash = leanHash(depth + 1);
      const directGrants = mapDirectGrants(grants);
      states.push({
        version: 1,
        containerId,
        organizationId: "org-1",
        epoch: 1,
        previousManifestHash: null,
        eventHash: PLACEHOLDER_HASH,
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
    return actual === vector.expect
      ? null
      : `expected ${String(vector.expect)}, got ${String(actual)}`;
  });
});

test("local checkpoint verifier matches every Lean Gate F4 vector", async () => {
  const { checkpoint } = await accessFixture();
  await assertVectorsMatch(checkpoint, (vector) => {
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
          eventHash: PLACEHOLDER_HASH,
          structuralHash: PLACEHOLDER_HASH,
          grantRoot: PLACEHOLDER_HASH,
          referencedPrincipalHeads: [],
          referencedUserDeviceHeads: [],
          keyTargetHash: PLACEHOLDER_HASH,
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

    const actual = guardOutcome(() =>
      verifyAccessManifestLocalCheckpoint({
        current,
        localCheckpoint,
        checkpointPredecessors,
      }),
    );

    return actual === vector.expect
      ? null
      : `expected ${vector.expect}, got ${actual}`;
  });
});

test("KEK verifier matches every Lean Gate F4 lineage vector end to end", async () => {
  const { lineage } = await accessFixture();
  const placeholderHash = leanHash(999);
  const childEpochId = await computeContainerKekPublicCommitment({
    containerId: "child-1",
    keyEpoch: 1,
    containerKeyPublicKey: KEY_1,
  });
  const mismatches: string[] = [];

  for (const vector of lineage) {
    const epochIds = new Map<number, string>();
    const epochPositions = new Map<number, number>();
    const firstManifestByEpoch = new Map<
      number,
      VerifiedContainerAccessManifest
    >();
    const manifests: VerifiedContainerAccessManifest[] = [];
    let previousManifestHash: string | null = null;
    let headEpochNum: number | null = null;

    for (let index = 0; index < vector.epochs.length; index += 1) {
      const epochNum = vector.epochs[index] ?? null;
      const manifestHash = leanHash(index + 1);
      const eventHash = leanHash(1000 + index + 1);
      let epochId: string | null = null;
      if (epochNum !== null) {
        headEpochNum = epochNum;
        let existingId = epochIds.get(epochNum);
        if (existingId === undefined) {
          const position = epochPositions.size;
          epochPositions.set(epochNum, position);
          existingId = await computeContainerKekPublicCommitment({
            containerId: "parent-1",
            keyEpoch: position + 1,
            containerKeyPublicKey: KEY_1,
          });
          epochIds.set(epochNum, existingId);
        }
        epochId = existingId;
      }

      const verified = makeContainerManifest({
        containerId: "parent-1",
        epoch: index + 1,
        eventId: `parent-event-${index + 1}`,
        eventType: index === 0 ? "container.create" : "container.rekey",
        manifestHash,
        eventHash,
        previousManifestHash,
        containerKeyEpochId: epochId,
        placeholderHash,
      });
      manifests.push(verified);
      if (epochNum !== null && !firstManifestByEpoch.has(epochNum)) {
        firstManifestByEpoch.set(epochNum, verified);
      }
      previousManifestHash = manifestHash;
    }

    if (headEpochNum === null) {
      mismatches.push(`${vector.label}: lineage has no head epoch`);
      continue;
    }

    // Pin the child to a historical parent epoch whenever the lineage has one
    // distinct from the current head so `verifyContainerKekState` exercises
    // `parentLineageEvidence` and Rust `historical_binding` end to end.
    let pinnedEpochNum = headEpochNum;
    for (const candidate of epochPositions.keys()) {
      if (candidate !== headEpochNum) {
        pinnedEpochNum = candidate;
        break;
      }
    }

    const headEpochId = epochIds.get(headEpochNum);
    const headPosition = epochPositions.get(headEpochNum);
    const pinnedEpochId = epochIds.get(pinnedEpochNum);
    const pinnedPosition = epochPositions.get(pinnedEpochNum);
    const pinnedManifest = firstManifestByEpoch.get(pinnedEpochNum);
    const headManifest = manifests.at(-1);
    if (
      headEpochId === undefined ||
      headPosition === undefined ||
      pinnedEpochId === undefined ||
      pinnedPosition === undefined ||
      pinnedManifest === undefined ||
      headManifest === undefined
    ) {
      mismatches.push(`${vector.label}: failed to resolve fixture epochs`);
      continue;
    }

    const parentKeyEpochOf = (
      id: string,
      position: number,
      manifest: VerifiedContainerAccessManifest,
    ) => ({
      id,
      containerId: "parent-1",
      keyEpoch: position + 1,
      accessManifestHash: manifest.manifestHash,
      createdByManifestHash: manifest.manifestHash,
      createdByEventHash: manifest.event.eventHash,
      parentContainerKeyEpochId: null,
    });
    const pinnedParentKeyEpoch = parentKeyEpochOf(
      pinnedEpochId,
      pinnedPosition,
      pinnedManifest,
    );
    const pinnedParentKeyEpochHash =
      await computeContainerKeyEpochHash(pinnedParentKeyEpoch);
    const headParentKeyEpoch = parentKeyEpochOf(
      headEpochId,
      headPosition,
      headManifest,
    );
    const headParentKeyEpochHash =
      await computeContainerKeyEpochHash(headParentKeyEpoch);

    const parentKekState = makeVerifiedContainerKekState({
      containerId: "parent-1",
      accessManifestHash: headManifest.manifestHash,
      containerKeyEpochId: headEpochId,
      containerKeyEpoch: headPosition + 1,
      keyEpochHash: headParentKeyEpochHash,
      parentContainerKeyEpochId: null,
      keyTargetHash: placeholderHash,
      recipientTargets: [],
      wraps: [],
      keyEpoch: headParentKeyEpoch,
    });

    const childManifestHash = leanHash(500);
    const childEventHash = leanHash(501);
    const childManifest = makeContainerManifest({
      containerId: "child-1",
      eventId: "child-event-1",
      manifestHash: childManifestHash,
      eventHash: childEventHash,
      parentContainerId: "parent-1",
      parentManifestHash: pinnedManifest.manifestHash,
      dependencyManifestHashes: [pinnedManifest.manifestHash],
      containerKeyEpochId: childEpochId,
      placeholderHash,
    });

    const result = await verifyContainerKekState({
      containerManifest: childManifest,
      parentKekState,
      parentManifestHistory: manifests,
      allowHistoricalParentEpoch: true,
      principalPolicies: [],
      userRecipientKeys: [],
      keyEpoch: {
        id: childEpochId,
        containerId: "child-1",
        keyEpoch: 1,
        accessManifestHash: childManifestHash,
        createdByManifestHash: childManifestHash,
        createdByEventHash: childEventHash,
        parentContainerKeyEpochId: pinnedEpochId,
      },
      wraps: [
        {
          containerKeyEpochId: childEpochId,
          recipientKind: "container",
          recipientId: "parent-1",
          recipientKeyEpochId: pinnedEpochId,
          recipientKeyFingerprint: pinnedParentKeyEpochHash,
          kemCipherText: "kem:parent-1",
          wrappedKey: "wrapped:parent-1",
          wrapManifestHash: childManifestHash,
        },
      ],
    });

    const actual = result.ok ? "ok" : result.error.code;
    if (actual !== vector.expect) {
      mismatches.push(
        `${vector.label}: expected ${vector.expect}, got ${actual}`,
      );
    }
  }

  expect(mismatches).toEqual([]);
});

test("path integrity and required-access guards match every Lean Gate F4 vector", async () => {
  const { pathIntegrity } = await accessFixture();
  await assertVectorsMatch(pathIntegrity, (vector) => {
    const path = vector.path.map((node, index) =>
      makeContainerManifest({
        containerId: `container-${node.containerId}`,
        organizationId: `org-${node.orgId}`,
        eventId: `ev-${vector.label}-${index}`,
        manifestHash: leanHash(node.manifestHash),
        eventHash: leanHash(2000 + index),
        parentContainerId:
          node.parentContainerId === null
            ? null
            : `container-${node.parentContainerId}`,
        parentManifestHash:
          node.parentManifestHash === null
            ? null
            : leanHash(node.parentManifestHash),
        directGrants: mapDirectGrants(node.grants),
        placeholderHash: PLACEHOLDER_HASH,
      }),
    );

    const integrity = guardOutcome(() =>
      assertContainerPathIntegrity(path, "lean"),
    );
    if (integrity !== vector.expectIntegrity) {
      return `integrity expected ${vector.expectIntegrity}, got ${integrity}`;
    }
    const required = guardOutcome(() =>
      requireContainerPathUserAccess({
        label: "lean",
        minimumAccessLevel: vector.minimum,
        path,
        principalPolicies: [],
        userId: TARGET_USER,
      }),
    );
    return required === vector.expectRequire
      ? null
      : `require expected ${vector.expectRequire}, got ${required}`;
  });
});
