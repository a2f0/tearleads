import { expect, test } from "bun:test";
import {
  CONTAINER_KEK_KEYRING_SEAL_SUITE,
  type ContainerKekKeyring,
  openContainerKekKeyring,
  verifyContainerKekKeyringEntry,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import { shareAndRevokeRoot } from "../../test/helpers/blobs/staleBundleHealKit";
import { buildRootContainerRekeyMutation } from "../../test/helpers/containers/containerRekey";
import { registeredRootDocument } from "../../test/helpers/keyingWriterProjectionKit";
import { postContainerRekeyRequest } from "../../test/helpers/routes/writerProjectionFixtures";
import { expectServedDocumentProjection } from "../../test/helpers/servedWriterProjection";

function rootContainerKek(projection: DocumentWriterProjectionResponse) {
  const path = projection.authorizingContainerPaths[0];
  if (!path) throw new Error("expected an authorizing container path");
  const kek = path.containerKeks.at(-1);
  if (!kek) throw new Error("expected a container KEK");
  return kek;
}

async function commitRekey(
  owner: TestUser,
  containerId: string,
  request: unknown,
): Promise<void> {
  const response = await postContainerRekeyRequest(owner, containerId, request);
  expect(response.status).toBe(200);
}

test("the projection ships the sealed keyring in place of predecessor KEKs", async () => {
  const { created, owner, root } = await registeredRootDocument();

  const initial = rootContainerKek(
    await expectServedDocumentProjection(created.id, owner.token),
  );
  expect(initial.containerKeyEpoch).toBe(1);
  // Epoch 1 has no history to seal, so its projection carries no keyring.
  expect(initial.keyring).toBeNull();
  expect("predecessorKeks" in initial).toBe(false);

  const { revokedKek } = await shareAndRevokeRoot({ owner, root });
  const current = rootContainerKek(
    await expectServedDocumentProjection(created.id, owner.token),
  );
  expect(current.containerKeyEpochId).toBe(revokedKek.containerKeyEpochId);
  expect("predecessorKeks" in current).toBe(false);
  expect(current.keyring).toMatchObject({
    containerId: root.kekState.containerId,
    containerKeyEpochId: revokedKek.containerKeyEpochId,
    sealingSuite: CONTAINER_KEK_KEYRING_SEAL_SUITE,
    version: 1,
  });
});

test("opening the served keyring under the current KEK yields the full history", async () => {
  const { created, owner, root } = await registeredRootDocument();
  const firstRekey = await buildRootContainerRekeyMutation({
    previous: root,
    signer: owner,
  });
  await commitRekey(owner, root.kekState.containerId, firstRekey.request);
  const secondRekey = await buildRootContainerRekeyMutation({
    previous: firstRekey.container,
    signer: owner,
  });
  await commitRekey(owner, root.kekState.containerId, secondRekey.request);

  const current = rootContainerKek(
    await expectServedDocumentProjection(created.id, owner.token),
  );
  expect(current.containerKeyEpoch).toBe(3);
  expect(current.containerKeyEpochId).toBe(
    secondRekey.kekState.containerKeyEpochId,
  );

  const entries = await openContainerKekKeyring({
    keyEpoch: current.containerKeyEpoch,
    keyring: current.keyring as unknown as ContainerKekKeyring,
    successorContainerKey: secondRekey.plaintextKek,
  });
  // Entry ordinal i is key epoch i + 1: the registered epoch-1 KEK, then the
  // first-rekey epoch-2 KEK, each recovered in the one decrypt.
  expect(entries.map((entry) => entry.containerKeyEpochId)).toEqual([
    root.kekState.containerKeyEpochId,
    firstRekey.kekState.containerKeyEpochId,
  ]);
  expect(entries).toEqual([...secondRekey.keyringEntries]);
  // The first-rekey key is real material minted by the helper, so its epoch id
  // recomputes from the recovered key. (The registration helper discards the
  // epoch-1 plaintext, so that entry is stand-in material by kit design and is
  // asserted by identity above instead.)
  const epochTwoEntry = entries[1];
  if (!epochTwoEntry) throw new Error("expected the epoch-2 keyring entry");
  await expect(
    verifyContainerKekKeyringEntry({
      containerId: root.kekState.containerId,
      entry: epochTwoEntry,
      keyEpoch: 2,
    }),
  ).resolves.toBeUndefined();
});
