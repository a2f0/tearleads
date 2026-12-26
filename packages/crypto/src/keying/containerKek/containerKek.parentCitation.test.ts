import { expect, test } from "bun:test";
import { generateSigningSeedAndKeyPair } from "../../signing/generateKeyPair";
import { createVerifiedContainerAccessEvent } from "../access/accessEvent.testFixtures";
import { userGrant } from "../containerAccess/containerAccessScenario.testFixtures";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import {
  normalizeContainerAccessEventBody,
  verifyContainerKekState,
} from "../index";
import {
  createContainerKeyEpochFixture,
  createVerifiedContainerKekStateFixture,
} from "./containerKek.testFixtures";
import {
  createContainerParentWrapFixture,
  createKeyedContainerFixture,
} from "./containerKekScenario.testFixtures";

test("a child parent epoch must match its signed creation citation", async () => {
  const parent = await createKeyedContainerFixture({
    containerId: "parent",
    keyMaterialLabel: "parent-old",
    directGrants: [userGrant("owner", "admin")],
  });
  const replacement = await createKeyedContainerFixture({
    containerId: "parent",
    keyMaterialLabel: "parent-new",
    directGrants: parent.state.directGrants,
  });
  const child = await createKeyedContainerFixture({
    containerId: "child",
    keyMaterialLabel: "child-key",
    directGrants: [],
    parent,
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
        await createContainerParentWrapFixture(
          keyEpoch.id,
          parentKek,
          child.manifestHash,
        ),
      ],
    });
  };

  expect((await verifyAgainst(parent)).ok).toBe(true);
  // A self-consistent replacement epoch record and target cannot change the
  // parent citation already committed by the child's signed creation event.
  expectVerificationError(await verifyAgainst(replacement), "key_epoch_reuse");
});

test("withholding either of two signed parent dependencies cannot select the authoritative citation", async () => {
  const cited = await createKeyedContainerFixture({
    containerId: "parent",
    keyMaterialLabel: "cited-parent",
    directGrants: [],
  });
  const other = await createKeyedContainerFixture({
    containerId: "parent",
    keyMaterialLabel: "other-parent",
    directGrants: [],
  });
  const child = await createKeyedContainerFixture({
    containerId: "child",
    keyMaterialLabel: "cited-child",
    directGrants: [],
    parent: cited,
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
  const signed = await createKeyedContainerFixture({
    containerId: "child",
    containerKeyEpochId: child.state.containerKeyEpochId,
    directGrants: [],
    parent: cited,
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
  const wrap = await createContainerParentWrapFixture(
    keyEpoch.id,
    parentKek,
    signed.manifestHash,
  );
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
