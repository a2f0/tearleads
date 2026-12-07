import { expect, test } from "bun:test";
import { generateSigningSeedAndKeyPair } from "../../signing/generateKeyPair";
import { createVerifiedContainerAccessEvent } from "../access/accessEvent.testFixtures";
import { createContainerManifestFixture } from "../containerAccess/containerAccess.testFixtures";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import {
  normalizeContainerAccessEventBody,
  verifyContainerKekState,
} from "../index";
import {
  createContainerKeyEpochFixture,
  createContainerKeyWrap,
  createVerifiedContainerKekStateFixture,
} from "./containerKek.testFixtures";
import { fixtureContainerKekMaterialId as kekId } from "./containerKekMaterial.testFixtures";

test("a child parent epoch must match its signed creation citation", async () => {
  const parent = await createContainerManifestFixture({
    containerId: "parent",
    containerKeyEpochId: await kekId("parent-old", "parent"),
    directGrants: [
      { subjectType: "user", subjectId: "owner", accessLevel: "admin" },
    ],
  });
  const replacement = await createContainerManifestFixture({
    containerId: "parent",
    containerKeyEpochId: await kekId("parent-new", "parent"),
    directGrants: parent.state.directGrants,
  });
  const child = await createContainerManifestFixture({
    containerId: "child",
    containerKeyEpochId: await kekId("child-key", "child"),
    directGrants: [],
    parentContainerId: "parent",
    parentManifestHash: parent.manifestHash,
  });
  const verifyAgainst = async (manifest: typeof parent) => {
    const parentKek = await createVerifiedContainerKekStateFixture({
      manifest,
      recipientUserId: "owner",
    });
    const keyEpoch = await createContainerKeyEpochFixture({
      manifest: child,
      parentContainerKeyEpochId: parentKek.containerKeyEpochId,
    });
    return verifyContainerKekState({
      containerManifest: child,
      keyEpoch,
      parentKekState: parentKek,
      parentManifestHistory: [parent, replacement],
      wraps: [
        await createContainerKeyWrap({
          containerKeyEpochId: keyEpoch.id,
          recipientKind: "container",
          recipientId: parentKek.containerId,
          recipientKeyEpochId: parentKek.containerKeyEpochId,
          recipientKeyFingerprint: parentKek.keyEpochHash,
          wrapManifestHash: child.manifestHash,
        }),
      ],
    });
  };

  expect((await verifyAgainst(parent)).ok).toBe(true);
  // A self-consistent replacement epoch record and target cannot change the
  // parent citation already committed by the child's signed creation event.
  expectVerificationError(await verifyAgainst(replacement), "key_epoch_reuse");
});

test("withholding either of two signed parent dependencies cannot select the authoritative citation", async () => {
  const cited = await createContainerManifestFixture({
    containerId: "parent",
    containerKeyEpochId: await kekId("cited-parent", "parent"),
    directGrants: [],
  });
  const other = await createContainerManifestFixture({
    containerId: "parent",
    containerKeyEpochId: await kekId("other-parent", "parent"),
    directGrants: [],
  });
  const child = await createContainerManifestFixture({
    containerId: "child",
    containerKeyEpochId: await kekId("cited-child", "child"),
    directGrants: [],
    parentContainerId: "parent",
    parentManifestHash: cited.manifestHash,
  });
  const event = await createVerifiedContainerAccessEvent({
    body: normalizeContainerAccessEventBody(child.event.body),
    previousManifestHash: null,
    signer: generateSigningSeedAndKeyPair(),
    signerUserId: "owner",
    objectId: "child",
    organizationId: child.state.organizationId,
    dependencyManifestHashes: [cited.manifestHash, other.manifestHash].sort(),
  });
  const signed = await createContainerManifestFixture({
    containerId: "child",
    containerKeyEpochId: child.state.containerKeyEpochId,
    directGrants: [],
    parentContainerId: "parent",
    parentManifestHash: cited.manifestHash,
    event,
  });
  const parentKek = await createVerifiedContainerKekStateFixture({
    manifest: cited,
    recipientUserId: "owner",
    recipientUserIds: [],
  });
  const keyEpoch = await createContainerKeyEpochFixture({
    manifest: signed,
    parentContainerKeyEpochId: parentKek.containerKeyEpochId,
  });
  const wrap = await createContainerKeyWrap({
    containerKeyEpochId: keyEpoch.id,
    recipientKind: "container",
    recipientId: parentKek.containerId,
    recipientKeyEpochId: parentKek.containerKeyEpochId,
    recipientKeyFingerprint: parentKek.keyEpochHash,
    wrapManifestHash: signed.manifestHash,
  });
  const verifyOver = (parents: (typeof cited)[]) =>
    verifyContainerKekState({
      containerManifest: signed,
      keyEpoch,
      parentKekState: parentKek,
      parentManifestHistory: parents,
      wraps: [wrap],
    });
  // The cited manifest names the parent epoch, with or without the other.
  for (const parents of [[cited, other], [cited]]) {
    expect((await verifyOver(parents)).ok).toBe(true);
  }
  const withheld = await verifyOver([other]);
  expectVerificationError(withheld, "missing_dependency");
  expect(withheld.ok ? "" : withheld.error.message).toContain(
    "signed parent citation",
  );
});
