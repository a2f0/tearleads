import { expect, test } from "bun:test";
import * as fc from "fast-check";
import { createVerifiedContainerAccessEvent } from "../access/accessEvent.testFixtures";
import { createContainerManifestFixture } from "../containerAccess/containerAccess.testFixtures";
import { createMoveBody } from "../containerAccess/containerAccessScenario.testFixtures";
import { assertContainerPathIntegrity } from "../containerAccess/containerParentAuthority";
import { requireContainerPathUserAccess } from "../containerAccess/containerPathAccess";
import { fixtureContainerKekMaterialId } from "../containerKek/containerKekMaterial.testFixtures";
import { containerWrappingPublicKeyForTest } from "../containerKek/containerWrapping.testFixtures";
import { fixtureHash } from "../core/canonical.testFixtures";
import type { KeyingVerificationCode } from "../core/verificationError";
import {
  expectThrowsVerification,
  expectVerificationError,
} from "../core/verificationError.testFixtures";
import {
  computeAccessManifestHash,
  deriveContainerAccessManifest,
  resolveContainerPathUserAccessLevel,
  resolveHistoricalContainerPathUserAccessLevel,
  type VerifiedContainerAccessManifest,
  verifyContainerAccessManifest,
} from "../index";
import {
  buildContainerChain,
  containerChainPlanArb,
  containerSuccessor,
  KEYING_PROPERTY_RUNS,
  signerPool,
} from "./keyingArbitraries.testFixtures";
import {
  buildContainerPath,
  containerPathPlanArb,
} from "./keyingPathArbitraries.testFixtures";

type ContainerPathPlan = Parameters<typeof buildContainerPath>[0];

function padDeepPathPlan(plan: ContainerPathPlan): ContainerPathPlan {
  const extraChildren = Array.from(
    { length: Math.max(0, 4 - plan.children.length) },
    () => [] as const,
  );
  return { ...plan, children: [...plan.children, ...extraChildren] };
}

async function createVerifiedForeignRoot(
  containerId: string,
): Promise<VerifiedContainerAccessManifest> {
  const pool = await signerPool();
  const creator = pool[0];
  if (!creator) throw new Error("signer pool is never empty");
  const created = await createContainerManifestFixture({
    containerId,
    directGrants: [
      {
        subjectType: "user",
        subjectId: creator.userId,
        accessLevel: "admin",
      },
    ],
    organizationId: "organization-foreign",
    signer: creator.signing,
    signerUserId: creator.userId,
  });
  const verified = await verifyContainerAccessManifest({
    manifest: created.manifest,
    expectedManifestHash: created.manifestHash,
    event: created.event,
  });
  if (!verified.ok) throw verified.error;
  return verified.value;
}

function expectMalformedPathRefused(
  path: readonly VerifiedContainerAccessManifest[],
  userId: string,
  code: KeyingVerificationCode,
  suffix: string,
): void {
  expectThrowsVerification(
    () => assertContainerPathIntegrity(path, "property"),
    code,
    `property ${suffix}`,
  );
  expectThrowsVerification(
    () => resolveContainerPathUserAccessLevel({ path, userId }),
    code,
    `container authorization ${suffix}`,
  );
  expectThrowsVerification(
    () => resolveHistoricalContainerPathUserAccessLevel({ path, userId }),
    code,
    `historical container authorization ${suffix}`,
  );
  expectThrowsVerification(
    () =>
      requireContainerPathUserAccess({
        label: "property",
        minimumAccessLevel: "read",
        path,
        principalPolicies: [],
        userId,
      }),
    code,
    `property ${suffix}`,
  );
}

test("property: inherited creation requires its authorizing root and cited parent", async () => {
  await fc.assert(
    fc.property(containerPathPlanArb, async (plan) => {
      const path = await buildContainerPath(plan, "inherited-create");
      const leaf = path.at(-1);
      if (!leaf) throw new Error("path is never empty");
      const parentPath = path.slice(0, -1);
      const verify = (parentContainerPath: typeof path) =>
        verifyContainerAccessManifest({
          manifest: leaf.manifest,
          expectedManifestHash: leaf.manifestHash,
          event: leaf.event,
          parentContainerPath,
        });

      // The signer has no direct grant anywhere below the root. This honest
      // twin needs the inherited authority, including across intermediate nodes.
      expect((await verify(parentPath)).ok).toBe(true);
      expectVerificationError(
        await verify(parentPath.slice(1)),
        "missing_dependency",
      );
      expectVerificationError(
        await verify(parentPath.slice(0, -1)),
        "missing_dependency",
      );
      const unrelated = await buildContainerChain(plan.root, "unrelated-root");
      const unrelatedRoot = unrelated.manifests.at(-1);
      if (!unrelatedRoot) throw new Error("root chain is never empty");
      // Every entry is authentic, and the endpoint is still the cited parent,
      // but the signer cannot borrow authority from a different root's grants.
      const spliced = [unrelatedRoot, ...parentPath.slice(1)];
      expectVerificationError(await verify(spliced), "missing_dependency");
      // Document authorization also uses the public current/historical folds.
      for (const resolve of [
        resolveContainerPathUserAccessLevel,
        resolveHistoricalContainerPathUserAccessLevel,
      ]) {
        const userId = leaf.event.event.signerUserId;
        expect(resolve({ path: parentPath, userId })).toBe("admin");
        expect(() => resolve({ path: spliced, userId })).toThrow(
          "not contiguous",
        );
      }
    }),
    { numRuns: KEYING_PROPERTY_RUNS },
  );
});

test("property: an authentic stale manifest cannot satisfy a requested head hash", async () => {
  await fc.assert(
    fc.property(containerChainPlanArb, fc.nat(), async (plan, pick) => {
      // Guarantee a successor without a precondition that discards short plans.
      const chain = await buildContainerChain(
        { ...plan, steps: [...plan.steps, { kind: "rekey" }] },
        "stale-requested-head",
      );
      const head = chain.manifests.at(-1);
      const previous = chain.manifests.at(-2);
      if (!head || !previous) throw new Error("a rekey creates a successor");
      expect(
        (
          await verifyContainerAccessManifest({
            manifest: head.manifest,
            expectedManifestHash: head.manifestHash,
            event: head.event,
            previousManifest: previous,
            previousContainerPath: [previous],
          })
        ).ok,
      ).toBe(true);

      const staleIndex = pick % (chain.manifests.length - 1);
      const stale = chain.manifests[staleIndex];
      if (!stale) throw new Error("stale index must name an earlier manifest");
      const stalePrevious = chain.manifests[staleIndex - 1] ?? null;
      const verifyStale = (expectedManifestHash: string) =>
        verifyContainerAccessManifest({
          manifest: stale.manifest,
          expectedManifestHash,
          event: stale.event,
          previousManifest: stalePrevious,
          previousContainerPath: stalePrevious ? [stalePrevious] : [],
        });
      expect((await verifyStale(stale.manifestHash)).ok).toBe(true);
      expectVerificationError(
        await verifyStale(head.manifestHash),
        "hash_mismatch",
      );
    }),
    { numRuns: KEYING_PROPERTY_RUNS },
  );
});

test("property: signed 3+ node path topology mutations fail closed while benign ancestor advancement succeeds", async () => {
  await fc.assert(
    fc.property(containerPathPlanArb, async (plan) => {
      // Guarantee a 5-node signed path [root, child0, child1, child2, leaf]
      // without discarding runs so parentPath keeps child2 as the cited parent
      // while still having two interior nodes (child0, child1) to swap/skip.
      const fullPath = await buildContainerPath(
        padDeepPathPlan(plan),
        "path-mutations",
      );
      const [root, child0, child1, child2, leaf] = fullPath;
      if (!root || !child0 || !child1 || !child2 || !leaf) {
        throw new Error("deep path always has five nodes");
      }
      const parentPath = [root, child0, child1, child2];
      const userId = leaf.event.event.signerUserId;
      const pool = await signerPool();
      const creator = pool[0];
      if (!creator) throw new Error("signer pool is never empty");

      const verifyLeaf = (
        parentContainerPath: readonly VerifiedContainerAccessManifest[],
      ) =>
        verifyContainerAccessManifest({
          manifest: leaf.manifest,
          expectedManifestHash: leaf.manifestHash,
          event: leaf.event,
          parentContainerPath,
        });

      // Honest twin passes both manifest verification and path resolvers.
      expect((await verifyLeaf(parentPath)).ok).toBe(true);
      expect(
        resolveContainerPathUserAccessLevel({ path: fullPath, userId }),
      ).toBe("admin");

      // Skipped intermediate, duplicated ancestor/parent, and swapped interior
      // nodes all keep child2 last so manifest verification reaches the
      // contiguity guard (not endpoint parent-hash mismatch).
      const skippedIntermediate = [root, child0, child2];
      const duplicatedRoot = [root, root, child0, child1, child2];
      const duplicatedParent = [root, child0, child1, child2, child2];
      const swappedInteriorParent = [root, child1, child0, child2];
      const ancestorAtTail = [root, child0, child1, child2, root];
      const swappedInteriorFull = [root, child1, child0, child2, leaf];

      for (const mutated of [
        skippedIntermediate,
        duplicatedRoot,
        duplicatedParent,
        swappedInteriorParent,
        ancestorAtTail,
        swappedInteriorFull,
      ]) {
        expectMalformedPathRefused(
          mutated,
          userId,
          "missing_dependency",
          "path is not contiguous",
        );
      }
      for (const mutatedParent of [
        skippedIntermediate,
        duplicatedRoot,
        duplicatedParent,
        swappedInteriorParent,
      ]) {
        expectVerificationError(
          await verifyLeaf(mutatedParent),
          "missing_dependency",
          "container.create path is not contiguous",
        );
      }

      // Cross-organization signed root splice fails closed with object_mismatch.
      const foreignRoot = await createVerifiedForeignRoot(
        "container-cross-org-root",
      );
      const crossOrgSplice = [foreignRoot, child0, child1, child2];
      expectMalformedPathRefused(
        crossOrgSplice,
        userId,
        "object_mismatch",
        "path crosses organizations",
      );
      expectVerificationError(
        await verifyLeaf(crossOrgSplice),
        "object_mismatch",
        "container.create parent path belongs to another organization",
      );

      // Benign F1 ancestor advancement: root rekeys to a newer manifest hash
      // while child0 retains its older creation-time parentManifestHash.
      const nextKeyEpochId = await fixtureContainerKekMaterialId(
        `${root.state.containerId}:f1-advance:${root.state.epoch + 1}`,
        root.state.containerId,
        root.state.epoch + 10,
      );
      const nextKeyPublicKey =
        containerWrappingPublicKeyForTest(nextKeyEpochId);
      const advancedRoot = await containerSuccessor({
        body: {
          eventType: "container.rekey",
          parentManifestHash: null,
          containerKeyEpochId: nextKeyEpochId,
          containerKeyPublicKey: nextKeyPublicKey,
          keyringHash: await fixtureHash(`f1-keyring:${nextKeyEpochId}`),
          predecessorBridgeHash: await fixtureHash(
            `f1-bridge:${nextKeyEpochId}`,
          ),
          referencedPrincipalHeads: root.state.referencedPrincipalHeads,
          referencedUserDeviceHeads: root.state.referencedUserDeviceHeads,
        },
        previous: root,
        signer: creator,
        state: {
          containerKeyEpochId: nextKeyEpochId,
          containerKeyPublicKey: nextKeyPublicKey,
        },
      });
      expect(advancedRoot.manifestHash).not.toBe(root.manifestHash);
      expect(child0.state.parentManifestHash).toBe(root.manifestHash);

      const advancedParentPath = [advancedRoot, child0, child1, child2];
      const advancedFullPath = [advancedRoot, child0, child1, child2, leaf];
      expect((await verifyLeaf(advancedParentPath)).ok).toBe(true);
      expect(() =>
        assertContainerPathIntegrity(advancedFullPath, "property"),
      ).not.toThrow();
      expect(
        resolveContainerPathUserAccessLevel({ path: advancedFullPath, userId }),
      ).toBe("admin");
      expect(
        resolveHistoricalContainerPathUserAccessLevel({
          path: advancedFullPath,
          userId,
        }),
      ).toBe("admin");
      expect(() =>
        requireContainerPathUserAccess({
          label: "property",
          minimumAccessLevel: "admin",
          path: advancedFullPath,
          principalPolicies: [],
          userId,
        }),
      ).not.toThrow();
    }),
    { numRuns: KEYING_PROPERTY_RUNS },
  );
});

test("property: signed 3+ node container.move source and destination path mutations fail closed", async () => {
  await fc.assert(
    fc.property(containerPathPlanArb, async (plan) => {
      const deepPlan = padDeepPathPlan(plan);
      const sourceFull = await buildContainerPath(deepPlan, "move-source");
      const destFull = await buildContainerPath(deepPlan, "move-dest");
      const [sRoot, s0, s1, s2, leaf] = sourceFull;
      const [dRoot, d0, d1, d2] = destFull;
      if (!sRoot || !s0 || !s1 || !s2 || !leaf || !dRoot || !d0 || !d1 || !d2) {
        throw new Error("deep paths always have at least five nodes");
      }
      const destParentPath = [dRoot, d0, d1, d2];
      const pool = await signerPool();
      const creator = pool[0];
      if (!creator) throw new Error("signer pool is never empty");

      const moveEpochId = await fixtureContainerKekMaterialId(
        `${leaf.state.containerId}:move:${leaf.state.epoch + 1}`,
        leaf.state.containerId,
        leaf.state.epoch + 10,
      );
      const body = createMoveBody(leaf, d2, {
        containerKeyEpochId: moveEpochId,
      });
      const event = await createVerifiedContainerAccessEvent({
        body,
        objectId: leaf.state.containerId,
        organizationId: leaf.state.organizationId,
        previousManifestHash: leaf.manifestHash,
        signer: creator.signing,
        signerUserId: creator.userId,
      });
      const movedState = {
        ...leaf.state,
        epoch: leaf.state.epoch + 1,
        eventHash: event.eventHash,
        previousManifestHash: leaf.manifestHash,
        parentContainerId: d2.state.containerId,
        parentManifestHash: d2.manifestHash,
        containerKeyEpochId: body.containerKeyEpochId,
        containerKeyPublicKey: body.containerKeyPublicKey,
      };
      const manifest = await deriveContainerAccessManifest(movedState);
      const expectedManifestHash = await computeAccessManifestHash(manifest);

      const verifyMove = (
        previousContainerPath: readonly VerifiedContainerAccessManifest[],
        destinationParentContainerPath: readonly VerifiedContainerAccessManifest[],
      ) =>
        verifyContainerAccessManifest({
          event,
          manifest,
          expectedManifestHash,
          previousManifest: leaf,
          previousContainerPath,
          destinationParentContainerPath,
        });

      // Honest twin succeeds.
      expect((await verifyMove(sourceFull, destParentPath)).ok).toBe(true);

      const foreignRoot = await createVerifiedForeignRoot(
        "container-move-foreign-root",
      );

      // Malformed source paths (keeping `leaf` last so each guard fires).
      for (const badSource of [
        [sRoot, s0, s2, leaf],
        [sRoot, sRoot, s0, s1, s2, leaf],
        [sRoot, s1, s0, s2, leaf],
      ]) {
        expectVerificationError(
          await verifyMove(badSource, destParentPath),
          "missing_dependency",
          "container.move source path is not contiguous",
        );
      }
      expectVerificationError(
        await verifyMove([s0, s1, s2, leaf], destParentPath),
        "missing_dependency",
        "container.move source path must start at a root",
      );
      expectVerificationError(
        await verifyMove([foreignRoot, s0, s1, s2, leaf], destParentPath),
        "object_mismatch",
        "container.move source path crosses organizations",
      );

      // Malformed destination paths (keeping `d2` last so topology checks fire;
      // cross-org destination is refused first by the parent-org guard).
      for (const badDest of [
        [dRoot, d0, d2],
        [dRoot, dRoot, d0, d1, d2],
        [dRoot, d1, d0, d2],
      ]) {
        expectVerificationError(
          await verifyMove(sourceFull, badDest),
          "missing_dependency",
          "container.move destination path is not contiguous",
        );
      }
      expectVerificationError(
        await verifyMove(sourceFull, [d0, d1, d2]),
        "missing_dependency",
        "container.move destination path must start at a root",
      );
      expectVerificationError(
        await verifyMove(sourceFull, [foreignRoot, d0, d1, d2]),
        "object_mismatch",
        "container.move destination parent path belongs to another organization",
      );
    }),
    { numRuns: KEYING_PROPERTY_RUNS },
  );
});
