import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { verifyContainerKekState } from "@tearleads/crypto";
import {
  createContainerRotationArtifacts,
  createContainerRotationManifests,
  verifyUserContainerKekState,
} from "../../../test/helpers/accessWrite/containerKekFixtures";
import {
  createContainerKekStoreUserKey,
  createContainerKekStoreKeyEpoch as createContainerKeyEpochFixture,
} from "../../../test/helpers/containers/containerKekStoreFixtures";
import {
  getContainerKeyEpochKeyring,
  getCurrentContainerKeyEpoch,
} from "../read/containerKekStore";
import { storeVerifiedContainerKekState } from "./containerKekStore";

test("container KEK store advances a revoke rekey with its sealed keyring", async () => {
  const adminUserId = crypto.randomUUID();
  const removedUserId = crypto.randomUUID();
  const adminGrant = {
    subjectType: "user" as const,
    subjectId: adminUserId,
    accessLevel: "admin" as const,
  };
  const {
    containerId,
    currentManifest,
    newKey,
    newKeyEpochId,
    oldKey,
    oldKeyEpochId,
    previousManifest,
  } = await createContainerRotationManifests({
    currentGrants: [adminGrant],
    previousGrants: [
      adminGrant,
      { subjectType: "user", subjectId: removedUserId, accessLevel: "read" },
    ],
    saltPrefix: "revoke",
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
