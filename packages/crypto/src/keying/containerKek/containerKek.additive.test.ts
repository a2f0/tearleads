import { expect, test } from "bun:test";
import { userGrant } from "../containerAccess/containerAccessScenario.testFixtures";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import { verifyContainerKekState } from "../index";
import { createContainerKeyEpochFixture } from "./containerKek.testFixtures";
import {
  createKeyedContainerFixture,
  createUserWrapFixture,
} from "./containerKekScenario.testFixtures";
import { createContainerUserRecipientKey } from "./containerUserRecipientKey.testFixtures";

test("verifyContainerKekState accepts additive wraps on the existing KEK epoch", async () => {
  const originalManifest = await createKeyedContainerFixture({
    containerId: "additive-container",
    keyMaterialLabel: "additive-container-key-epoch-1",
    directGrants: [userGrant("alice", "read")],
  });
  const currentManifest = await createKeyedContainerFixture({
    containerId: originalManifest.state.containerId,
    containerKeyEpochId: originalManifest.state.containerKeyEpochId,
    directGrants: [
      ...originalManifest.state.directGrants,
      userGrant("bob", "read"),
    ],
    epoch: 2,
    previousManifestHash: originalManifest.manifestHash,
  });
  const aliceKey = await createContainerUserRecipientKey("alice");
  const bobKey = await createContainerUserRecipientKey("bob");
  const keyEpoch = await createContainerKeyEpochFixture({
    manifest: currentManifest,
    createdByManifest: originalManifest,
  });
  const state = await verifyContainerKekState({
    containerManifest: currentManifest,
    containerManifestHistory: [originalManifest],
    keyEpoch,
    userRecipientKeys: [aliceKey, bobKey],
    wraps: [
      await createUserWrapFixture(
        keyEpoch.id,
        aliceKey,
        originalManifest.manifestHash,
      ),
      await createUserWrapFixture(
        keyEpoch.id,
        bobKey,
        currentManifest.manifestHash,
      ),
    ],
  });

  expectVerificationError(
    await verifyContainerKekState({
      containerManifest: currentManifest,
      containerManifestHistory: [originalManifest],
      keyEpoch: await createContainerKeyEpochFixture({
        manifest: currentManifest,
      }),
      userRecipientKeys: [aliceKey, bobKey],
      wraps: [],
    }),
    "key_epoch_reuse",
  );

  expect(state.ok).toBe(true);
  if (state.ok) {
    expect(state.value.containerKeyEpochId).toBe(
      originalManifest.state.containerKeyEpochId ?? "",
    );
    expect(state.value.wraps.map((wrap) => wrap.wrapManifestHash)).toEqual([
      originalManifest.manifestHash,
      currentManifest.manifestHash,
    ]);
  }
});
