import { expect, test } from "bun:test";
import { CONTAINER_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import {
  accessManifestFromResponse,
  arrangeRootChild,
  createChild,
  expectMutationSuccess,
} from "../../../test/helpers/containers/containerMutationRoutes";
import {
  postContainerMove,
  postContainerRekey,
  postContainerRevoke,
  postContainerUserGrant,
  rotateUserKeyEpoch,
} from "../../../test/helpers/containers/mutationFixtures";
import { postJson } from "../../../test/helpers/containers/postJson";
import { createDocumentInChildContainer } from "../../../test/helpers/containers/projectionFixtures";
import { registeredUser } from "../../../test/helpers/registerUser";
import {
  decodeServedContainerProjection,
  queryContainerWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";

async function expectStaleRecipient(response: Response): Promise<void> {
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    code: CONTAINER_MUTATION_ERROR_CODES.stateStale,
    error: "Recipient user key fingerprint is stale",
  });
}

test("container share targeting a stale userKeyEpoch is rejected with 409 stale, and succeeds after refreshing to the current epoch", async () => {
  const { child, owner, recipient, root } = await arrangeRootChild();
  const writeGrant = {
    accessLevel: "write",
    ancestors: [root.bundle],
    head: child,
    parentKekState: root.kekState,
    recipient,
    signer: owner,
  } as const;

  // Advance recipient from userKeyEpoch 1 -> 2 on the server while keeping
  // `recipient` locally pinned to the stale epoch 1 credentials.
  const rotated = await rotateUserKeyEpoch(recipient);
  expect(rotated.userKeyEpoch).toBe(2);

  await expectStaleRecipient(await postContainerUserGrant(writeGrant));

  // Refreshing the recipient's key epoch to v2 succeeds.
  recipient.userDeviceStateHash = rotated.userDeviceStateHash;
  recipient.userKeyEpoch = rotated.userKeyEpoch;
  recipient.userEncryptionKem = rotated.userEncryptionKem;

  const freshResponse = await postContainerUserGrant(writeGrant);
  expect(freshResponse.status, await freshResponse.clone().text()).toBe(200);
});

test("stored historical container user wraps remain valid for writer projections and document syncs after the recipient userKeyEpoch advances", async () => {
  const { child, owner, recipient, root } = await arrangeRootChild();

  // Share the child container with recipient at userKeyEpoch 1.
  const shared = await expectMutationSuccess(
    await postContainerUserGrant({
      accessLevel: "write",
      ancestors: [root.bundle],
      head: child,
      parentKekState: root.kekState,
      recipient,
      signer: owner,
    }),
  );

  const document = await createDocumentInChildContainer({
    child: shared,
    owner,
    root,
  });

  // Advance recipient from userKeyEpoch 1 -> 2 without rekeying the container.
  const rotated = await rotateUserKeyEpoch(recipient);
  expect(rotated.userKeyEpoch).toBe(2);

  // Writer projection reads still validate the historical epoch-1 wrap via
  // `loadUserRecipientKeysForContainerKek`.
  const projectionRes = await queryContainerWriterProjectionRequest(
    child.containerId,
    recipient.token,
  );
  expect(projectionRes.status, await projectionRes.clone().text()).toBe(200);
  const projection = decodeServedContainerProjection(
    await projectionRes.json(),
  );
  expect(projection.containerKeks.at(-1)?.wraps).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        recipientKind: "user",
        recipientId: recipient.userId,
      }),
    ]),
  );

  // Document syncs continue to succeed for both recipient and owner while the
  // container holds the historical epoch-1 user wrap.
  for (const token of [recipient.token, owner.token]) {
    const syncRes = await postJson({
      path: `/documents/${document.id}/sync`,
      request: {
        contentKeyEpoch: document.contentKeyBundle.contentKeyEpoch,
        expectedLinkSetManifestHash: document.accessManifest.manifestHash,
        expectedTargetHash: document.contentKeyBundle.targetHash,
        localVersionVector: null,
        outgoingUpdates: [],
        supportsPullPagination: true,
      },
      token,
    });
    expect(syncRes.status, await syncRes.clone().text()).toBe(200);
  }
});

test("container.grant carries over an unchanged stale direct-user recipient while revoke, rekey, and move reject stale user wraps with 409", async () => {
  const { child, owner, recipient: bob, root } = await arrangeRootChild();
  const carol = await registeredUser();
  const destination = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });

  // Share child with Bob at Bob's epoch 1.
  const shareBob = await expectMutationSuccess(
    await postContainerUserGrant({
      accessLevel: "write",
      ancestors: [root.bundle],
      head: child,
      parentKekState: root.kekState,
      recipient: bob,
      signer: owner,
    }),
  );

  // Advance Bob from userKeyEpoch 1 -> 2.
  const rotatedBob = await rotateUserKeyEpoch(bob);
  expect(rotatedBob.userKeyEpoch).toBe(2);

  // Adding Carol (at Carol's current epoch 1) carries over Bob's unchanged
  // epoch-1 recipient key and must succeed.
  const shareCarol = await expectMutationSuccess(
    await postContainerUserGrant({
      accessLevel: "read",
      ancestors: [root.bundle],
      containerManifestHistory: [accessManifestFromResponse(child)],
      head: shareBob,
      parentKekState: root.kekState,
      recipient: carol,
      signer: owner,
    }),
  );

  // Rotating events (revoke, rekey, move) mint a brand-new container KEK and
  // must reject any retained direct-user recipient still targeting stale
  // epoch-1 keys with 409 state_stale.
  const { response: revokeRes } = await postContainerRevoke({
    ancestors: [root.bundle],
    head: shareCarol,
    parentKekState: root.kekState,
    revokedUser: carol,
    signer: owner,
  });
  await expectStaleRecipient(revokeRes);

  const { response: rekeyRes } = await postContainerRekey({
    ancestors: [root.bundle],
    head: shareCarol,
    parentKekState: root.kekState,
    signer: owner,
  });
  await expectStaleRecipient(rekeyRes);

  const { response: moveRes } = await postContainerMove({
    destinationAncestors: [root.bundle],
    destinationParent: destination,
    head: shareCarol,
    previousAncestors: [root.bundle],
    signer: owner,
  });
  await expectStaleRecipient(moveRes);
});
