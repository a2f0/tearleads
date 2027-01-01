import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { computeDocumentContentKeyTargetHash } from "@tearleads/crypto";
import {
  createVerifiedContainerManifest,
  insertContainerKeyEpoch,
  setupDocumentTargets,
  storeContainerHead,
  storeContainerHeadPair,
  storeDocumentLinkSet,
} from "../../../test/helpers/documentContentKeyStoreFixtures";
import { staleLink } from "../../../test/helpers/documents/documentKekTargetFixtures";
import { storeVerifiedAccessManifest } from "../write/accessManifestStore";
import { resolveCurrentDocumentKekTargets } from "./documentKekTargets";

test("resolveCurrentDocumentKekTargets derives targets from linked container heads", async () => {
  const documentId = crypto.randomUUID();
  const {
    firstContainer,
    firstContainerId,
    organizationId,
    secondContainer,
    secondContainerId,
  } = await storeContainerHeadPair();
  const documentManifest = await storeDocumentLinkSet({
    containerManifestHashes: [
      firstContainer.manifestHash,
      secondContainer.manifestHash,
    ],
    documentId,
    linkedContainerIds: [secondContainerId, firstContainerId],
    organizationId,
  });

  const targets = await resolveCurrentDocumentKekTargets(documentId, db);
  const expectedTargets = [
    {
      containerId: firstContainerId,
      containerManifestHash: firstContainer.manifestHash,
      containerKeyEpochId: `${firstContainerId}:key-epoch-1`,
      containerKeyEpoch: 1,
    },
    {
      containerId: secondContainerId,
      containerManifestHash: secondContainer.manifestHash,
      containerKeyEpochId: `${secondContainerId}:key-epoch-1`,
      containerKeyEpoch: 1,
    },
  ].sort((left, right) => left.containerId.localeCompare(right.containerId));

  expect(targets.linkSetManifestHash).toBe(documentManifest.manifestHash);
  expect(targets.targets).toEqual(expectedTargets);
  expect(targets.documentKeyTargetHash).toBe(
    await computeDocumentContentKeyTargetHash(targets.targets),
  );
});

test("resolveCurrentDocumentKekTargets uses the container manifest key epoch", async () => {
  const {
    documentId,
    firstContainer: container,
    firstContainerId: containerId,
  } = await setupDocumentTargets(1);
  await insertContainerKeyEpoch({
    containerId,
    keyEpoch: 2,
    keyEpochId: `${containerId}:unreferenced-key-epoch-2`,
    manifestHash: container.manifestHash,
  });

  const targets = await resolveCurrentDocumentKekTargets(documentId, db);

  expect(targets.targets).toEqual([
    {
      containerId,
      containerManifestHash: container.manifestHash,
      containerKeyEpochId: `${containerId}:key-epoch-1`,
      containerKeyEpoch: 1,
    },
  ]);
});

test("resolveCurrentDocumentKekTargets rejects key epochs bound outside current same-epoch history", async () => {
  const organizationId = crypto.randomUUID();
  const documentId = crypto.randomUUID();
  const containerId = crypto.randomUUID();
  const initialKeyEpochId = `${containerId}:key-epoch-1`;
  const currentKeyEpochId = `${containerId}:key-epoch-2`;
  const initialContainer = await createVerifiedContainerManifest({
    containerId,
    containerKeyEpochId: initialKeyEpochId,
    organizationId,
    salt: "initial-key-epoch",
  });
  const currentContainer = await createVerifiedContainerManifest({
    containerId,
    containerKeyEpochId: currentKeyEpochId,
    epoch: 2,
    organizationId,
    previousManifestHash: initialContainer.manifestHash,
    salt: "current-key-epoch",
  });
  await storeVerifiedAccessManifest({ verifiedManifest: initialContainer }, db);
  await storeVerifiedAccessManifest({ verifiedManifest: currentContainer }, db);
  await insertContainerKeyEpoch({
    containerId,
    keyEpoch: 2,
    keyEpochId: currentKeyEpochId,
    manifestHash: initialContainer.manifestHash,
  });
  await storeDocumentLinkSet({
    containerManifestHashes: [currentContainer.manifestHash],
    documentId,
    linkedContainerIds: [containerId],
    organizationId,
  });

  await expect(
    resolveCurrentDocumentKekTargets(documentId, db),
  ).rejects.toEqual(staleLink("epoch", containerId));
});

test("resolveCurrentDocumentKekTargets rejects linked containers with stale parent KEK edges", async () => {
  const organizationId = crypto.randomUUID();
  const documentId = crypto.randomUUID();
  const rootContainerId = crypto.randomUUID();
  const childContainerId = crypto.randomUUID();
  const rootKeyEpochId = `${rootContainerId}:key-epoch-1`;
  const childKeyEpochId = `${childContainerId}:key-epoch-1`;
  const root = await storeContainerHead({
    containerId: rootContainerId,
    containerKeyEpochId: rootKeyEpochId,
    organizationId,
    salt: "root",
  });
  const child = await storeContainerHead({
    containerId: childContainerId,
    containerKeyEpochId: childKeyEpochId,
    organizationId,
    parentContainerId: rootContainerId,
    parentContainerKeyEpochId: rootKeyEpochId,
    parentManifestHash: root.manifestHash,
    salt: "child",
  });
  await storeDocumentLinkSet({
    containerManifestHashes: [child.manifestHash],
    documentId,
    linkedContainerIds: [childContainerId],
    organizationId,
  });

  await expect(
    resolveCurrentDocumentKekTargets(documentId, db),
  ).resolves.toEqual(
    expect.objectContaining({
      linkedContainerKeyEpochIds: [childKeyEpochId],
    }),
  );

  const rotatedRootKeyEpochId = `${rootContainerId}:key-epoch-2`;
  const rotatedRoot = await storeContainerHead({
    containerId: rootContainerId,
    containerKeyEpochId: rotatedRootKeyEpochId,
    epoch: 2,
    organizationId,
    previousManifestHash: root.manifestHash,
    salt: "root-rotated",
  });

  await expect(
    resolveCurrentDocumentKekTargets(documentId, db),
  ).rejects.toEqual(staleLink("parent edge", childContainerId));

  const rotatedChildKeyEpochId = `${childContainerId}:key-epoch-2`;
  await storeContainerHead({
    containerId: childContainerId,
    containerKeyEpochId: rotatedChildKeyEpochId,
    epoch: 2,
    organizationId,
    parentContainerId: rootContainerId,
    parentContainerKeyEpochId: rotatedRootKeyEpochId,
    parentManifestHash: rotatedRoot.manifestHash,
    previousManifestHash: child.manifestHash,
    salt: "child-rotated",
  });

  await expect(
    resolveCurrentDocumentKekTargets(documentId, db),
  ).resolves.toEqual(
    expect.objectContaining({
      linkedContainerKeyEpochIds: [rotatedChildKeyEpochId],
    }),
  );
});
