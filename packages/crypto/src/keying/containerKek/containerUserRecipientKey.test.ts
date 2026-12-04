import { expect, test } from "bun:test";
import { createContainerManifestFixture } from "../containerAccess/containerAccess.testFixtures";
import { fixtureHash } from "../core/canonical.testFixtures";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import { verifyContainerKekState } from "./containerKek";
import { createVerifiedContainerKekStateFixture } from "./containerKek.testFixtures";
import { fixtureContainerKekMaterialId } from "./containerKekMaterial.testFixtures";

test("KEK verification binds every user recipient label to its identity", async () => {
  const userId = "user";
  const manifest = await createContainerManifestFixture({
    containerId: "container",
    containerKeyEpochId: await fixtureContainerKekMaterialId(
      "key",
      "container",
    ),
    directGrants: [
      { subjectType: "user", subjectId: userId, accessLevel: "write" },
    ],
  });
  const state = await createVerifiedContainerKekStateFixture({
    manifest,
    recipientUserId: userId,
  });
  const wrap = state.wraps[0];
  if (!wrap) throw new Error("Missing fixture wrap");
  const head = manifest.state.referencedUserDeviceHeads[0];
  if (!head) throw new Error("Missing fixture user device head");
  const verifyLabel = (recipientKeyEpochId: string) =>
    verifyContainerKekState({
      containerManifest: manifest,
      keyEpoch: state.keyEpoch,
      wraps: [{ ...wrap, recipientKeyEpochId }],
      userRecipientKeys: [
        {
          userId,
          userDeviceStateHash: head.userDeviceStateHash,
          userKeyEpoch: head.userKeyEpoch,
          recipientKeyEpochId,
          recipientKeyFingerprint: wrap.recipientKeyFingerprint,
        },
      ],
    });
  expect((await verifyLabel(wrap.recipientKeyEpochId)).ok).toBe(true);
  for (const label of [
    `user:another-user:${head.userKeyEpoch}:${head.userDeviceStateHash}`,
    `user:${userId}:2:${head.userDeviceStateHash}`,
    `user:${userId}:${head.userKeyEpoch}:${await fixtureHash("another-state")}`,
    `user:${userId}:encapsulation:${wrap.recipientKeyFingerprint}`,
  ]) {
    expectVerificationError(await verifyLabel(label), "invalid_shape");
  }
});
