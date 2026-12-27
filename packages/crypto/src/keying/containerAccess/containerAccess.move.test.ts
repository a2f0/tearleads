import { test } from "bun:test";
import { containerWrappingPublicKeyForTest } from "../containerKek/containerWrapping.testFixtures";
import { expectVerificationError } from "../core/verificationError.testFixtures";
import type { VerifiedContainerAccessManifest } from "../index";
import { createContainerManifestFixture } from "./containerAccess.testFixtures";
import {
  createMoveBody,
  createSingleUserContainerFixture,
  type SigningFixture,
  verifyContainerNextTransition,
} from "./containerAccessScenario.testFixtures";

const ADMIN_USER_ID = "admin-user";

function createAdminContainer(
  containerId: string,
  containerKeyEpochId: string,
  options: {
    readonly parent?: VerifiedContainerAccessManifest;
    readonly signer?: SigningFixture;
  } = {},
) {
  return createSingleUserContainerFixture({
    containerId,
    containerKeyEpochId,
    userId: ADMIN_USER_ID,
    accessLevel: "admin",
    ...(options.parent ? { parent: options.parent } : {}),
    ...(options.signer ? { signer: options.signer } : {}),
  });
}

function createEmptyChildContainer(
  containerId: string,
  containerKeyEpochId: string,
  parent: VerifiedContainerAccessManifest,
  signer: SigningFixture,
) {
  return createContainerManifestFixture({
    containerId,
    containerKeyEpochId,
    directGrants: [],
    parentContainerId: parent.state.containerId,
    parentManifestHash: parent.manifestHash,
    signer,
    signerUserId: ADMIN_USER_ID,
  });
}

test("verifyContainerAccessManifest rejects moving a container under its descendant", async () => {
  const { container: root, signer } = await createAdminContainer(
    "root-container",
    "root-key-epoch-1",
  );
  const child = await createEmptyChildContainer(
    "child-container",
    "child-key-epoch-1",
    root,
    signer,
  );
  const grandchild = await createEmptyChildContainer(
    "grandchild-container",
    "grandchild-key-epoch-1",
    child,
    signer,
  );
  const body = createMoveBody(child, grandchild, {
    containerKeyEpochId: "child-key-epoch-2",
  });
  const { result } = await verifyContainerNextTransition({
    previous: child,
    body,
    signer,
    signerUserId: ADMIN_USER_ID,
    previousContainerPath: [root, child],
    destinationParentContainerPath: [root, child, grandchild],
    stateOverrides: {
      parentContainerId: grandchild.state.containerId,
      parentManifestHash: grandchild.manifestHash,
      containerKeyEpochId: "child-key-epoch-2",
    },
  });

  expectVerificationError(result, "object_mismatch");
});

test("verifyContainerAccessManifest rejects moves that desync epoch and key", async () => {
  const { container: parent, signer } = await createAdminContainer(
    "move-destination-parent",
    "destination-key-epoch-1",
  );
  const { container: originParent } = await createAdminContainer(
    "move-origin-parent",
    "origin-key-epoch-1",
    { signer },
  );
  const { container: previous } = await createAdminContainer(
    "moved-container",
    "moved-key-epoch-1",
    { parent: originParent, signer },
  );
  // An unchanged epoch that republishes a different wrapping key would send
  // descendants to a key the container's real KEK cannot open.
  const body = createMoveBody(previous, parent, {
    containerKeyEpochId: previous.state.containerKeyEpochId ?? "",
    containerKeyPublicKey: containerWrappingPublicKeyForTest("unrelated-epoch"),
  });
  const { result } = await verifyContainerNextTransition({
    previous,
    body,
    signer,
    signerUserId: ADMIN_USER_ID,
    previousContainerPath: [originParent, previous],
    destinationParentContainerPath: [parent],
    stateOverrides: {
      parentContainerId: body.parentContainerId,
      parentManifestHash: body.parentManifestHash,
      containerKeyEpochId: body.containerKeyEpochId,
      containerKeyPublicKey: body.containerKeyPublicKey,
    },
  });

  expectVerificationError(result, "key_epoch_reuse");
});

test("verifyContainerAccessManifest rejects container.move that reuses the previous KEK epoch and wrapping key", async () => {
  const { container: originParent, signer } = await createAdminContainer(
    "origin-parent",
    "origin-parent-key-epoch-1",
  );
  const { container: destinationParent } = await createAdminContainer(
    "destination-parent",
    "destination-parent-key-epoch-1",
    { signer },
  );
  const previous = await createEmptyChildContainer(
    "child-container",
    "child-key-epoch-1",
    originParent,
    signer,
  );
  const body = createMoveBody(previous, destinationParent, {
    containerKeyEpochId: previous.state.containerKeyEpochId ?? "",
    containerKeyPublicKey: previous.state.containerKeyPublicKey ?? "",
  });
  const { result } = await verifyContainerNextTransition({
    previous,
    body,
    signer,
    signerUserId: ADMIN_USER_ID,
    previousContainerPath: [originParent, previous],
    destinationParentContainerPath: [destinationParent],
    stateOverrides: {
      parentContainerId: body.parentContainerId,
      parentManifestHash: body.parentManifestHash,
    },
  });

  expectVerificationError(result, "key_epoch_reuse");
});
