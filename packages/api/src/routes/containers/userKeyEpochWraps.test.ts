import { expect, test } from "bun:test";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  deriveUserEncryptionKeyPair,
  generateUserDeviceKeys,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { CONTAINER_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import invariant from "invariant";
import {
  commitUserDeviceState,
  fetchUserDeviceChain,
} from "../../../test/helpers/api";
import { buildContainerGrantRequest } from "../../../test/helpers/containerGrantMutation";
import {
  accessManifestFromResponse,
  createChild,
  expectMutationSuccess,
  kekStateFromResponse,
  postMutation,
} from "../../../test/helpers/containerMutationRoutes";
import {
  bootstrapRoot,
  createDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerAndAuthenticate } from "../../../test/helpers/registerUser";
import {
  decodeServedContainerProjection,
  queryContainerWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";
import { routeApp } from "../../routeApp";

/**
 * Rotates a registered user's `user_device_states` chain from epoch 1 to
 * epoch 2 via `PUT /auth/device-state` by replacing their initial device,
 * returning the new epoch credentials without mutating `user` unless desired.
 */
async function rotateUserKeyEpoch(user: TestUser) {
  const chainRes = await fetchUserDeviceChain(user.userId, user.token);
  expect(chainRes.status).toBe(200);
  const served = (await chainRes.json()) as { links: UserDeviceStateLink[] };
  const identity = {
    userId: user.userId,
    rootSigningPublicKey: user.signing.signingPublicKey,
    rootRecoveryPublicKey: user.kem.publicKey,
  };
  const verified = await verifyUserDeviceChain({
    identity,
    links: served.links,
  });
  if (!verified.ok) throw verified.error;

  const replacementDevice = generateUserDeviceKeys();
  const nextSecret = createUserKeyEpochSecret();
  const nextEncryptionKem = deriveUserEncryptionKeyPair(nextSecret);
  const authored = await authorUserDeviceState({
    identity,
    progress: verified.value,
    addDevices: [
      {
        deviceId: replacementDevice.deviceId,
        signingPublicKey: replacementDevice.signingKeyPair.signingPublicKey,
        encapsulationPublicKey:
          replacementDevice.encapsulationKeyPair.publicKey,
        label: null,
      },
    ],
    removeDeviceIds: [user.device.deviceId],
    keyEpochSecrets: [user.userKeyEpochSecret, nextSecret],
    signer: {
      kind: "root",
      signingPrivateKey: user.signing.signingPrivateKey,
    },
    signedAt: new Date("2026-04-08T00:00:00.000Z").toISOString(),
  });
  const commitRes = await commitUserDeviceState(authored.bundle, user.token);
  expect(commitRes.status, await commitRes.clone().text()).toBe(200);
  const stateHash = authored.progress.stateHashes[1];
  invariant(stateHash, "expected v2 user device state hash");

  return {
    device: replacementDevice,
    userDeviceStateHash: stateHash,
    userEncryptionKem: nextEncryptionKem,
    userKeyEpoch: authored.bundle.link.state.keyEpoch,
    userKeyEpochSecret: nextSecret,
  };
}

test("container share targeting a stale userKeyEpoch is rejected with 409 stale, and succeeds after refreshing to the current epoch", async () => {
  const owner = createTestUser();
  const recipient = createTestUser();
  await registerAndAuthenticate(owner);
  await registerAndAuthenticate(recipient);

  const root = await bootstrapRoot(owner);
  const child = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  const childBundle = accessManifestFromResponse(child);
  const childKekState = kekStateFromResponse(child);

  // Advance recipient from userKeyEpoch 1 -> 2 on the server while keeping
  // `recipient` locally pinned to the stale epoch 1 credentials.
  const rotated = await rotateUserKeyEpoch(recipient);
  expect(rotated.userKeyEpoch).toBe(2);

  const staleResponse = await postMutation({
    path: `/containers/${child.containerId}/share`,
    request: await buildContainerGrantRequest({
      accessLevel: "write",
      parentKekState: root.kekState,
      previous: childBundle,
      previousContainerPath: [root.bundle, childBundle],
      previousKekState: childKekState,
      recipient,
      signer: owner,
    }),
    token: owner.token,
  });
  expect(staleResponse.status).toBe(409);
  expect(await staleResponse.json()).toEqual({
    code: CONTAINER_MUTATION_ERROR_CODES.stateStale,
    error: "Recipient user key fingerprint is stale",
  });

  // Refreshing the recipient's key epoch to v2 succeeds.
  recipient.userDeviceStateHash = rotated.userDeviceStateHash;
  recipient.userKeyEpoch = rotated.userKeyEpoch;
  recipient.userEncryptionKem = rotated.userEncryptionKem;

  const freshResponse = await postMutation({
    path: `/containers/${child.containerId}/share`,
    request: await buildContainerGrantRequest({
      accessLevel: "write",
      parentKekState: root.kekState,
      previous: childBundle,
      previousContainerPath: [root.bundle, childBundle],
      previousKekState: childKekState,
      recipient,
      signer: owner,
    }),
    token: owner.token,
  });
  expect(freshResponse.status, await freshResponse.clone().text()).toBe(200);
});

test("stored historical container user wraps remain valid for writer projections and document syncs after the recipient userKeyEpoch advances", async () => {
  const owner = createTestUser();
  const recipient = createTestUser();
  await registerAndAuthenticate(owner);
  await registerAndAuthenticate(recipient);

  const root = await bootstrapRoot(owner);
  const child = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  const childBundle = accessManifestFromResponse(child);
  const childKekState = kekStateFromResponse(child);

  // Share the child container with recipient at userKeyEpoch 1.
  const shared = await expectMutationSuccess(
    await postMutation({
      path: `/containers/${child.containerId}/share`,
      request: await buildContainerGrantRequest({
        accessLevel: "write",
        parentKekState: root.kekState,
        previous: childBundle,
        previousContainerPath: [root.bundle, childBundle],
        previousKekState: childKekState,
        recipient,
        signer: owner,
      }),
      token: owner.token,
    }),
  );
  const sharedBundle = accessManifestFromResponse(shared);
  const sharedKekState = kekStateFromResponse(shared);

  const document = await createDocument({
    owner,
    root: {
      bundle: sharedBundle,
      kekState: sharedKekState,
      principalPolicies: root.principalPolicies,
    },
    containerPath: [root.bundle, sharedBundle],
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
    const syncRes = await routeApp.request(`/documents/${document.id}/sync`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        contentKeyEpoch: document.contentKeyBundle.contentKeyEpoch,
        expectedLinkSetManifestHash: document.accessManifest.manifestHash,
        expectedTargetHash: document.contentKeyBundle.targetHash,
        localVersionVector: null,
        outgoingUpdates: [],
        supportsPullPagination: true,
      }),
    });
    expect(syncRes.status, await syncRes.clone().text()).toBe(200);
  }
});
