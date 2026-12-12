import { expect, test } from "bun:test";
import {
  authorUserDeviceState,
  createUserKeyEpochSecret,
  deriveUserEncryptionKeyPair,
  generateUserDeviceKeys,
  type UserDeviceStateLink,
  verifyUserDeviceChain,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type { AccessManifestBundleWire } from "@tearleads/validators/request";
import { CONTAINER_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import invariant from "invariant";
import {
  commitUserDeviceState,
  fetchUserDeviceChain,
} from "../../../test/helpers/api";
import { buildContainerGrantRequest } from "../../../test/helpers/containerGrantMutation";
import {
  buildMoveRequest,
  buildRekeyRequest,
  buildRevokeRequest,
} from "../../../test/helpers/containerMutationRotations";
import {
  accessManifestFromResponse,
  arrangeRootChild,
  type ContainerHead,
  createChild,
  expectMutationSuccess,
  headRequestBase,
  kekStateFromResponse,
  postMutation,
} from "../../../test/helpers/containerMutationRoutes";
import { createDocument } from "../../../test/helpers/keyingWriterProjectionKit";
import { registeredUser } from "../../../test/helpers/registerUser";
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
        descriptor: null,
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

/** Posts a direct-user grant built against the head, signed by `signer`. */
async function postUserGrant(
  input: ContainerHead & {
    readonly accessLevel: "read" | "write";
    readonly containerManifestHistory?: readonly AccessManifestBundleWire[];
    readonly recipient: TestUser;
    readonly signer: TestUser;
  },
): Promise<Response> {
  return postMutation({
    path: `/containers/${input.head.containerId}/share`,
    request: await buildContainerGrantRequest({
      ...headRequestBase(input),
      accessLevel: input.accessLevel,
      containerManifestHistory: input.containerManifestHistory,
      recipient: input.recipient,
      signer: input.signer,
    }),
    token: input.signer.token,
  });
}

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

  await expectStaleRecipient(await postUserGrant(writeGrant));

  // Refreshing the recipient's key epoch to v2 succeeds.
  recipient.userDeviceStateHash = rotated.userDeviceStateHash;
  recipient.userKeyEpoch = rotated.userKeyEpoch;
  recipient.userEncryptionKem = rotated.userEncryptionKem;

  const freshResponse = await postUserGrant(writeGrant);
  expect(freshResponse.status, await freshResponse.clone().text()).toBe(200);
});

test("stored historical container user wraps remain valid for writer projections and document syncs after the recipient userKeyEpoch advances", async () => {
  const { child, owner, recipient, root } = await arrangeRootChild();

  // Share the child container with recipient at userKeyEpoch 1.
  const shared = await expectMutationSuccess(
    await postUserGrant({
      accessLevel: "write",
      ancestors: [root.bundle],
      head: child,
      parentKekState: root.kekState,
      recipient,
      signer: owner,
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

test("container.grant carries over an unchanged stale direct-user recipient while revoke, rekey, and move reject stale user wraps with 409", async () => {
  const { child, owner, recipient: bob, root } = await arrangeRootChild();
  const carol = await registeredUser();
  const destination = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  const destinationBundle = accessManifestFromResponse(destination);
  const destinationKekState = kekStateFromResponse(destination);

  // Share child with Bob at Bob's epoch 1.
  const shareBob = await expectMutationSuccess(
    await postUserGrant({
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
    await postUserGrant({
      accessLevel: "read",
      ancestors: [root.bundle],
      containerManifestHistory: [accessManifestFromResponse(child)],
      head: shareBob,
      parentKekState: root.kekState,
      recipient: carol,
      signer: owner,
    }),
  );
  const bothSharedBundle = accessManifestFromResponse(shareCarol);
  const bothSharedKekState = kekStateFromResponse(shareCarol);

  // Rotating events (revoke, rekey, move) mint a brand-new container KEK and
  // must reject any retained direct-user recipient still targeting stale
  // epoch-1 keys with 409 state_stale.
  const staleRevokeReq = await buildRevokeRequest({
    parentKekState: root.kekState,
    previous: bothSharedBundle,
    previousContainerPath: [root.bundle, bothSharedBundle],
    previousKekState: bothSharedKekState,
    revokedUser: carol,
    signer: owner,
  });
  const revokeRes = await postMutation({
    path: `/containers/${child.containerId}/revoke`,
    request: staleRevokeReq,
    token: owner.token,
  });
  await expectStaleRecipient(revokeRes);

  const staleRekeyReq = await buildRekeyRequest({
    parentKekState: root.kekState,
    previous: bothSharedBundle,
    previousContainerPath: [root.bundle, bothSharedBundle],
    previousKekState: bothSharedKekState,
    signer: owner,
  });
  const rekeyRes = await postMutation({
    path: `/containers/${child.containerId}/rekey`,
    request: staleRekeyReq,
    token: owner.token,
  });
  await expectStaleRecipient(rekeyRes);

  const staleMoveReq = await buildMoveRequest({
    destinationParent: destinationBundle,
    destinationParentKekState: destinationKekState,
    destinationParentPath: [root.bundle, destinationBundle],
    previous: bothSharedBundle,
    previousContainerPath: [root.bundle, bothSharedBundle],
    previousKekState: bothSharedKekState,
    signer: owner,
  });
  const moveRes = await postMutation({
    path: `/containers/${child.containerId}/move`,
    request: staleMoveReq,
    token: owner.token,
  });
  await expectStaleRecipient(moveRes);
});
