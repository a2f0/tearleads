import { expect, test } from "bun:test";
import {
  db,
  withDatabaseStatementCounter,
} from "@tearleads/api-shared/postgres";
import {
  createVerifiedContainerManifest,
  createVerifiedDocumentLinkSetManifest,
  insertContainerKeyEpoch,
} from "../../../../test/helpers/documentContentKeyStoreFixtures";
import { documentHeadGuardFixture } from "../../../../test/helpers/documents/documentHeadGuardFixture";
import { staleLink } from "../../../../test/helpers/documents/documentKekTargetFixtures";
import { lockAccessManifestHeadRows } from "../../../access/read/accessManifestStore";
import {
  assertDocumentKekTargetsCurrent,
  resolveCurrentDocumentKekTargets,
} from "../../../access/read/documentKekTargets";
import { storeVerifiedAccessManifest } from "../../../access/write/accessManifestStore";
import { lockSyncDocumentWriteFrontier } from "./syncWriteFrontier";

// Internal fallback tests: old and new targets come from distinct genuine
// signed heads. They do not invent a seed path with intervening link writes.
for (const acquire of ["container", "document"] as const) {
  test(`newly acquired ${acquire} rows supersede earlier create targets`, async () => {
    const f = await documentHeadGuardFixture();
    const containerIds = f.currentManifest.state.linkedContainerIds;
    expect(f.previousTargets.targets.linkSetManifestHash).not.toBe(
      f.currentManifest.manifestHash,
    );
    await db.transaction(async (tx) => {
      if (acquire === "document") {
        await lockAccessManifestHeadRows(
          "container",
          containerIds,
          tx,
          "share",
        );
      } else {
        await lockAccessManifestHeadRows(
          "document",
          [f.document.id],
          tx,
          "update",
        );
      }
      const result = lockSyncDocumentWriteFrontier({
        createdTargets: f.previousTargets,
        authorizingContainerIds: containerIds,
        documentId: f.document.id,
        frontier: {
          linkSetManifestHash: f.currentManifest.manifestHash,
          linkedContainerIds: containerIds,
        },
        tx,
      });
      await expect(result).resolves.toMatchObject({
        targets: { linkSetManifestHash: f.currentManifest.manifestHash },
      });
      expect(
        (await result).targets.targets
          .map((target) => target.containerId)
          .sort(),
      ).toEqual([...containerIds].sort());
    });
  });
}

async function storeContainerWithKeyEpoch(input: {
  readonly containerId: string;
  readonly epoch?: number;
  readonly organizationId: string;
  readonly parentContainerId?: string;
  readonly parentKeyEpochId?: string;
  readonly parentManifestHash?: string;
  readonly previousManifestHash?: string;
  readonly salt: string;
}) {
  const epoch = input.epoch ?? 1;
  const keyEpochId = `${input.containerId}:key-epoch-${epoch}`;
  const manifest = await createVerifiedContainerManifest({
    containerId: input.containerId,
    containerKeyEpochId: keyEpochId,
    epoch,
    organizationId: input.organizationId,
    ...(input.parentContainerId === undefined
      ? {}
      : { parentContainerId: input.parentContainerId }),
    ...(input.parentManifestHash === undefined
      ? {}
      : { parentManifestHash: input.parentManifestHash }),
    ...(input.previousManifestHash === undefined
      ? {}
      : { previousManifestHash: input.previousManifestHash }),
    salt: input.salt,
  });
  await storeVerifiedAccessManifest({ verifiedManifest: manifest }, db);
  await insertContainerKeyEpoch({
    containerId: input.containerId,
    keyEpoch: epoch,
    keyEpochId,
    manifestHash: manifest.manifestHash,
    ...(input.parentKeyEpochId === undefined
      ? {}
      : { parentContainerKeyEpochId: input.parentKeyEpochId }),
  });
  return { keyEpochId, manifest };
}

async function createHistoricalParentEdgeFixture() {
  const [organizationId, documentId, rootContainerId, childContainerId] = [
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
    crypto.randomUUID(),
  ];

  const root = await storeContainerWithKeyEpoch({
    containerId: rootContainerId,
    organizationId,
    salt: "root",
  });
  const child = await storeContainerWithKeyEpoch({
    containerId: childContainerId,
    organizationId,
    parentContainerId: rootContainerId,
    parentKeyEpochId: root.keyEpochId,
    parentManifestHash: root.manifest.manifestHash,
    salt: "child",
  });
  const documentManifest = await createVerifiedDocumentLinkSetManifest({
    containerManifestHashes: [child.manifest.manifestHash],
    documentId,
    linkedContainerIds: [childContainerId],
    organizationId,
  });
  await storeVerifiedAccessManifest({ verifiedManifest: documentManifest }, db);
  // Rotating the root leaves the child's parent edge historical: a lenient
  // read accepts it and a strict one refuses it.
  await storeContainerWithKeyEpoch({
    containerId: rootContainerId,
    epoch: 2,
    organizationId,
    previousManifestHash: root.manifest.manifestHash,
    salt: "root-rotated",
  });
  return { childContainerId, documentId, documentManifest, rootContainerId };
}

test("assertDocumentKekTargetsCurrent reuses a target read only at the same strictness", async () => {
  const { childContainerId, documentId, documentManifest, rootContainerId } =
    await createHistoricalParentEdgeFixture();
  const lenient = await resolveCurrentDocumentKekTargets(documentId, db, true);
  const lenientRead = { allowHistoricalParentEpochs: true, targets: lenient };

  const counter = { statements: 0 };
  await expect(
    withDatabaseStatementCounter(counter, () =>
      assertDocumentKekTargetsCurrent(
        {
          allowHistoricalParentEpochs: true,
          documentId,
          expectedTargetHash: lenient.documentKeyTargetHash,
        },
        db,
        lenientRead,
      ),
    ),
  ).resolves.toBe(lenient);
  expect(counter.statements).toBe(0);

  // A strict check never trusts the lenient read: it resolves again.
  await expect(
    assertDocumentKekTargetsCurrent(
      { documentId, expectedTargetHash: lenient.documentKeyTargetHash },
      db,
      lenientRead,
    ),
  ).rejects.toEqual(staleLink("parent edge", childContainerId));
  // Nor does a check of another document.
  await expect(
    assertDocumentKekTargetsCurrent(
      {
        allowHistoricalParentEpochs: true,
        documentId: crypto.randomUUID(),
        expectedTargetHash: lenient.documentKeyTargetHash,
      },
      db,
      lenientRead,
    ),
  ).rejects.toMatchObject({ status: 404 });
  // Even with every head already locked, the create-seed frontier seam must
  // not reinterpret this genuine historical-parent read as a strict one.
  await db.transaction(async (tx) => {
    await lockAccessManifestHeadRows(
      "container",
      [rootContainerId, childContainerId],
      tx,
      "share",
    );
    await lockAccessManifestHeadRows("document", [documentId], tx, "update");
    await expect(
      lockSyncDocumentWriteFrontier({
        createdTargets: lenientRead,
        authorizingContainerIds: [rootContainerId, childContainerId],
        documentId,
        frontier: {
          linkSetManifestHash: documentManifest.manifestHash,
          linkedContainerIds: [childContainerId],
        },
        tx,
      }),
    ).rejects.toEqual(staleLink("parent edge", childContainerId));
  });
});
