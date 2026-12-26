import { expect, test } from "bun:test";
import { generateSigningSeedAndKeyPair } from "../../signing/generateKeyPair";
import { createReferencedUserDeviceHead } from "../containerKek/containerUserRecipientKey.testFixtures";
import { containerWrappingPublicKeyForTest } from "../containerKek/containerWrapping.testFixtures";
import { fixtureHash } from "../core/canonical.testFixtures";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import type {
  ContainerAccessEventBody,
  ContainerAccessManifestState,
  ContainerDirectGrant,
} from "../index";
import { deriveContainerAccessManifest } from "../index";
import {
  KEYRING_HASH,
  PREDECESSOR_BRIDGE_HASH,
} from "./containerAccess.testFixtures";
import {
  createGrantBody,
  createSingleUserContainerFixture,
  userGrant,
  verifyContainerNextTransition,
} from "./containerAccessScenario.testFixtures";

test("verifyContainerAccessManifest rejects a forged API-only grant row", async () => {
  const adminUserId = "admin-user";
  const aliceUserId = "alice-user";
  const bobUserId = "bob-user";
  const { container: previous, signer: adminSigning } =
    await createSingleUserContainerFixture({
      containerId: "container-1",
      containerKeyEpochId: "container-key-epoch-1",
      userId: adminUserId,
      accessLevel: "admin",
    });
  const aliceHead = await createReferencedUserDeviceHead(aliceUserId);
  const bobHead = await createReferencedUserDeviceHead(bobUserId);
  const body = createGrantBody(
    previous,
    userGrant(aliceUserId, "read"),
    aliceHead,
  );
  const { result } = await verifyContainerNextTransition({
    previous,
    body,
    signer: adminSigning,
    signerUserId: adminUserId,
    stateOverrides: {
      directGrants: [
        ...previous.state.directGrants,
        body.grant,
        userGrant(bobUserId, "read"),
      ],
      referencedUserDeviceHeads: [
        ...previous.state.referencedUserDeviceHeads,
        aliceHead,
        bobHead,
      ],
    },
  });

  expectVerificationError(result, "hash_mismatch");
});

test("verifyContainerAccessManifest rejects container grants signed by non-admins", async () => {
  const adminUserId = "admin-user";
  const writerUserId = "writer-user";
  const aliceUserId = "alice-user";
  const writerSigning = generateSigningSeedAndKeyPair();
  const { container: previous } = await createSingleUserContainerFixture({
    containerId: "container-1",
    containerKeyEpochId: "container-key-epoch-1",
    userId: adminUserId,
    accessLevel: "admin",
    extraGrants: [userGrant(writerUserId, "write")],
  });
  const aliceHead = await createReferencedUserDeviceHead(aliceUserId);
  const body = createGrantBody(
    previous,
    userGrant(aliceUserId, "read"),
    aliceHead,
  );
  const { result } = await verifyContainerNextTransition({
    previous,
    body,
    signer: writerSigning,
    signerUserId: writerUserId,
    stateOverrides: {
      directGrants: [...previous.state.directGrants, body.grant],
      referencedUserDeviceHeads: [
        ...previous.state.referencedUserDeviceHeads,
        aliceHead,
      ],
    },
  });

  expectVerificationError(result, "unauthorized");
});

test("container managed-principal grants commit matching principal heads", async () => {
  const groupGrant: ContainerDirectGrant = {
    subjectType: "group",
    subjectId: "group-1",
    accessLevel: "write",
  };
  const state: ContainerAccessManifestState = {
    containerKeyPublicKey: containerWrappingPublicKeyForTest(
      "container-key-epoch-1",
    ),
    systemSlot: null,
    version: 1,
    containerId: "container-1",
    organizationId: "organization-1",
    epoch: 1,
    previousManifestHash: null,
    eventHash: await fixtureHash("container-event"),
    parentContainerId: null,
    parentManifestHash: null,
    metadataDocumentId: "container-1-metadata-document",
    containerKeyEpochId: "container-key-epoch-1",
    directGrants: [groupGrant],
    referencedPrincipalHeads: [],
    referencedUserDeviceHeads: [],
  };

  await expect(deriveContainerAccessManifest(state)).rejects.toThrow(
    "container access manifest is missing a referenced principal head",
  );

  await expect(
    deriveContainerAccessManifest({
      ...state,
      referencedPrincipalHeads: [
        {
          principalType: "group",
          principalId: groupGrant.subjectId,
          version: 1,
          keyEpoch: 1,
          stateHash: await fixtureHash("group-state"),
          keyFingerprint: await fixtureHash("group-key"),
        },
      ],
    }),
  ).resolves.toMatchObject({
    objectKind: "container",
    objectId: state.containerId,
  });
});

test("verifyContainerAccessManifest requires revokes to advance the KEK epoch", async () => {
  const { container: previous, signer: adminSigning } =
    await createSingleUserContainerFixture({
      containerId: "revoke-container",
      containerKeyEpochId: "container-key-epoch-1",
      userId: "admin-user",
      accessLevel: "admin",
      extraGrants: [userGrant("revoked-user", "read")],
    });
  const body: ContainerAccessEventBody = {
    containerKeyPublicKey: previous.state.containerKeyPublicKey,
    eventType: "container.revoke",
    parentManifestHash: null,
    containerKeyEpochId: previous.state.containerKeyEpochId,
    keyringHash: KEYRING_HASH,
    predecessorBridgeHash: PREDECESSOR_BRIDGE_HASH,
    referencedUserDeviceHeads: previous.state.referencedUserDeviceHeads.filter(
      (head) => head.userId !== "revoked-user",
    ),
    subjectType: "user",
    subjectId: "revoked-user",
  };
  const { result } = await verifyContainerNextTransition({
    previous,
    body,
    signer: adminSigning,
    signerUserId: "admin-user",
    reusePreviousManifest: true,
  });

  expectVerificationError(result, "key_epoch_reuse");
});
