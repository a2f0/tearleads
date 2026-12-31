import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { verifyContainerKekState } from "@tearleads/crypto";
import {
  createContainerRotationArtifacts,
  verifyUserContainerKekState,
} from "../../../test/helpers/accessWrite/containerKekFixtures";
import { createTestContainerKekMaterial } from "../../../test/helpers/containers/containerKekMaterial";
import {
  createContainerKekStoreUserKey,
  createContainerKekStoreKeyEpoch as createContainerKeyEpochFixture,
  createContainerKekStoreManifestFixture as createContainerManifestFixture,
} from "../../../test/helpers/containers/containerKekStoreFixtures";
import {
  getContainerKeyEpochKeyring,
  getCurrentContainerKeyEpoch,
} from "../read/containerKekStore";
import { storeVerifiedContainerKekState } from "./containerKekStore";

test("container KEK store advances a revoke rekey with its sealed keyring", async () => {
  const containerId = crypto.randomUUID();
  const organizationId = crypto.randomUUID();
  const { containerKeyEpochId: oldKeyEpochId, plaintextKek: oldKey } =
    await createTestContainerKekMaterial({ containerId, keyEpoch: 1 });
  const { containerKeyEpochId: newKeyEpochId, plaintextKek: newKey } =
    await createTestContainerKekMaterial({ containerId, keyEpoch: 2 });
  const adminUserId = crypto.randomUUID();
  const removedUserId = crypto.randomUUID();
  const previousManifest = await createContainerManifestFixture({
    containerId,
    containerKeyEpochId: oldKeyEpochId,
    organizationId,
    directGrants: [
      { subjectType: "user", subjectId: adminUserId, accessLevel: "admin" },
      { subjectType: "user", subjectId: removedUserId, accessLevel: "read" },
    ],
    salt: "revoke-previous",
  });
  const currentManifest = await createContainerManifestFixture({
    containerId,
    containerKeyEpochId: newKeyEpochId,
    organizationId,
    epoch: 2,
    previousManifestHash: previousManifest.manifestHash,
    directGrants: [
      { subjectType: "user", subjectId: adminUserId, accessLevel: "admin" },
    ],
    salt: "revoke-current",
  });
  const adminKey = await createContainerKekStoreUserKey(adminUserId);
  const removedKey = await createContainerKekStoreUserKey(removedUserId);
  const oldEpoch = await createContainerKeyEpochFixture({
    manifest: previousManifest,
    keyEpoch: 1,
  });
  const oldState = await verifyUserContainerKekState({
    manifest: previousManifest,
    keyEpoch: 1,
    userWraps: [{ userKey: adminKey }, { userKey: removedKey }],
  });
  const newState = await verifyUserContainerKekState({
    manifest: currentManifest,
    keyEpoch: 2,
    userWraps: [{ userKey: adminKey }],
  });
  const { predecessorBridge, keyring } = await createContainerRotationArtifacts(
    {
      containerId,
      keyEpoch: 2,
      oldKey,
      oldKeyEpochId,
      newKey,
      newKeyEpochId,
    },
  );

  await storeVerifiedContainerKekState(
    { keyring: null, predecessorBridge: null, verifiedState: oldState },
    db,
  );
  await storeVerifiedContainerKekState(
    { keyring, predecessorBridge, verifiedState: newState },
    db,
  );
  await expect(
    getCurrentContainerKeyEpoch(containerId, db),
  ).resolves.toMatchObject({
    id: newKeyEpochId,
    keyEpoch: 2,
    // Lookups omit the keyring blob; keyringDelivery reads it on demand.
    keyring: null,
    predecessorBridge: {
      predecessorContainerKeyEpochId: oldKeyEpochId,
      successorContainerKeyEpochId: newKeyEpochId,
    },
  });
  await expect(getContainerKeyEpochKeyring(newKeyEpochId, db)).resolves.toEqual(
    keyring,
  );
  await expect(
    verifyContainerKekState({
      containerManifest: currentManifest,
      keyEpoch: oldEpoch,
      userRecipientKeys: [adminKey, removedKey],
      wraps: oldState.wraps,
    }),
  ).resolves.toMatchObject({
    ok: false,
    error: { code: "key_epoch_reuse" },
  });
});
