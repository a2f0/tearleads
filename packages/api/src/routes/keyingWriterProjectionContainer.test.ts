import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessManifests,
  containerKeyEpochs,
} from "@tearleads/api-shared/schema";
import type { KeyingCanonicalJson } from "@tearleads/crypto";
import { eq } from "drizzle-orm";
import { expectMutationSuccess } from "../../test/helpers/containers/containerMutationRoutes";
import { buildRootContainerRekeyMutation } from "../../test/helpers/containers/containerRekey";
import type { StoredContainerMutation } from "../../test/helpers/containers/storedContainerMutation";
import { createChildContainer } from "../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  asVerifiedContainerManifest,
  bootstrapRoot,
  kekStateFromContainerResponse,
  registeredRoot,
} from "../../test/helpers/keyingWriterProjectionKit";
import { moveContainer } from "../../test/helpers/keyingWriterProjectionMove";
import { registeredUser } from "../../test/helpers/registerUser";
import { postContainerRekeyRequest } from "../../test/helpers/routes/writerProjectionFixtures";
import {
  expectServedContainerProjection,
  queryContainerProjectionItem,
} from "../../test/helpers/servedWriterProjection";

async function expectRootProjectionStatus(
  containerId: string,
  token: string,
  status: number,
): Promise<void> {
  expect(await queryContainerProjectionItem(containerId, token)).toMatchObject({
    containerId,
    failure: expect.objectContaining({ status }),
  });
}

test("POST /containers/writer-projections/query returns signed path and KEK projection", async () => {
  const { owner, root } = await registeredRoot();

  const body = await expectServedContainerProjection(
    root.kekState.containerId,
    owner.token,
  );
  expect(body.containerId).toBe(root.kekState.containerId);
  expect(
    body.path.map((entry: { manifestHash: string }) => entry.manifestHash),
  ).toEqual([root.bundle.manifestHash]);
  expect(body.path[0]?.event.eventHash).toBe(
    asVerifiedContainerManifest(root.bundle).event.eventHash,
  );
  expect(body.path[0]?.event.body).toMatchObject({
    eventType: "container.create",
  });
  expect(body.containerKeks).toHaveLength(1);
  expect(body.containerKeks[0]?.containerKeyEpochId).toBe(
    root.kekState.containerKeyEpochId,
  );
});

test("POST /containers/writer-projections/query verifies inherited parent KEK edges", async () => {
  const { owner, root } = await registeredRoot();
  const child = await createChildContainer({ parent: root, signer: owner });

  const body = await expectServedContainerProjection(
    child.containerId,
    owner.token,
  );
  expect(
    body.path.map((entry: { manifestHash: string }) => entry.manifestHash),
  ).toEqual([root.bundle.manifestHash, child.accessManifest.manifestHash]);
  expect(body.containerKeks).toHaveLength(2);
  expect(body.containerKeks[1]?.parentContainerKeyEpochId).toBe(
    root.kekState.containerKeyEpochId,
  );
});

test("POST /containers/writer-projections/query includes historical parent proofs after moving back to root", async () => {
  const { owner, root } = await registeredRoot();
  const parentA = await createChildContainer({ parent: root, signer: owner });
  const movedChild = await createChildContainer({
    parent: root,
    signer: owner,
  });
  const parentABundle = await accessManifestFromContainerResponse(parentA);
  const parentAKek = await kekStateFromContainerResponse(parentA);
  const movedChildCreateBundle =
    await accessManifestFromContainerResponse(movedChild);
  const movedUnderParentA = await moveContainer({
    destinationParent: parentABundle,
    destinationParentKekState: parentAKek,
    destinationParentPath: [root.bundle, parentABundle],
    previous: movedChildCreateBundle,
    previousContainerPath: [root.bundle, movedChildCreateBundle],
    previousKekState: await kekStateFromContainerResponse(movedChild),
    signer: owner,
  });
  const movedUnderParentABundle =
    await accessManifestFromContainerResponse(movedUnderParentA);
  const movedBackToRoot = await moveContainer({
    destinationParent: root.bundle,
    destinationParentKekState: root.kekState,
    destinationParentPath: [root.bundle],
    previous: movedUnderParentABundle,
    previousContainerPath: [
      root.bundle,
      parentABundle,
      movedUnderParentABundle,
    ],
    previousKekState: await kekStateFromContainerResponse(movedUnderParentA),
    signer: owner,
  });

  const body = await expectServedContainerProjection(
    movedChild.containerId,
    owner.token,
  );
  expect(
    body.path.map((entry: { manifestHash: string }) => entry.manifestHash),
  ).toEqual([
    root.bundle.manifestHash,
    (await accessManifestFromContainerResponse(movedBackToRoot)).manifestHash,
  ]);

  const movedChildHistoryHashes =
    body.containerKeks[1]?.containerManifestHistory?.map(
      (entry: { manifestHash: string }) => entry.manifestHash,
    ) ?? [];
  expect(movedChildHistoryHashes).toContain(
    movedUnderParentABundle.manifestHash,
  );
  expect(movedChildHistoryHashes).toContain(
    movedChildCreateBundle.manifestHash,
  );
  expect(movedChildHistoryHashes).toContain(parentABundle.manifestHash);
});

test("container projections and mutations preserve current KEKs across damaged history", async () => {
  const { owner, root } = await registeredRoot();
  const firstRekey = await buildRootContainerRekeyMutation({
    previous: root,
    signer: owner,
  });
  const firstResponse = await postContainerRekeyRequest(
    owner,
    root.kekState.containerId,
    firstRekey.request,
  );
  expect(firstResponse.status).toBe(200);
  const child = await createChildContainer({
    parent: firstRekey.container,
    signer: owner,
  });

  await db
    .update(containerKeyEpochs)
    .set({ wrappedPredecessorKey: "not-base64" })
    .where(eq(containerKeyEpochs.id, firstRekey.kekState.containerKeyEpochId));

  const rootProjection = await expectServedContainerProjection(
    root.kekState.containerId,
    owner.token,
  );
  expect(rootProjection.containerKeks[0]).toMatchObject({
    containerKeyEpochId: firstRekey.kekState.containerKeyEpochId,
    keyring: firstRekey.request.keyring,
  });

  const childProjection = await expectServedContainerProjection(
    child.containerId,
    owner.token,
  );
  expect(childProjection.containerKeks).toHaveLength(2);
  expect(childProjection.containerKeks[0]?.keyring).toEqual(
    firstRekey.request
      .keyring as unknown as StoredContainerMutation["containerKek"]["keyring"],
  );
  expect(childProjection.containerKeks[1]?.containerKeyEpochId).toBe(
    child.containerKek.containerKeyEpochId,
  );

  const secondRekey = await buildRootContainerRekeyMutation({
    previous: firstRekey.container,
    signer: owner,
  });
  const secondResponse = await postContainerRekeyRequest(
    owner,
    root.kekState.containerId,
    secondRekey.request,
  );
  const secondMutation = await expectMutationSuccess(secondResponse);
  expect(secondMutation.containerKek.keyring).toEqual(
    secondRekey.request
      .keyring as StoredContainerMutation["containerKek"]["keyring"],
  );
});

test("POST /containers/writer-projections/query rejects users without read access", async () => {
  const owner = await registeredUser();
  const outsider = await registeredUser();
  const root = await bootstrapRoot(owner);

  await expectRootProjectionStatus(
    root.kekState.containerId,
    outsider.token,
    403,
  );
});

test("POST /containers/writer-projections/query rejects malformed stored state", async () => {
  const { owner, root } = await registeredRoot();

  await db
    .update(accessManifests)
    .set({
      state: {
        ...root.bundle.state,
        version: 2,
      } as KeyingCanonicalJson,
    })
    .where(eq(accessManifests.manifestHash, root.bundle.manifestHash));

  await expectRootProjectionStatus(root.kekState.containerId, owner.token, 409);
});

test("POST /containers/writer-projections/query rejects tampered stored KEK state", async () => {
  const { owner, root } = await registeredRoot();

  await db
    .update(containerKeyEpochs)
    .set({
      accessManifestHash: "0".repeat(64),
    })
    .where(eq(containerKeyEpochs.id, root.kekState.containerKeyEpochId));

  await expectRootProjectionStatus(root.kekState.containerId, owner.token, 409);
});
