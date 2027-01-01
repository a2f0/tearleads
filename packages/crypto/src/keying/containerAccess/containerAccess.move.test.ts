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

/** The root a container leaves and the one it joins, of one administrator. */
async function createMoveParents() {
  const { container: originParent, signer } = await createAdminContainer(
    "origin-parent",
    "origin-parent-key-epoch-1",
  );
  const { container: destinationParent } = await createAdminContainer(
    "destination-parent",
    "destination-parent-key-epoch-1",
    { signer },
  );
  return { destinationParent, originParent, signer };
}

/** Moves `previous` from the last of `originPath` to `destination`. */
async function verifyMove(input: {
  readonly destination: VerifiedContainerAccessManifest;
  readonly destinationPath?: readonly VerifiedContainerAccessManifest[];
  readonly key: Parameters<typeof createMoveBody>[2];
  readonly originPath: readonly VerifiedContainerAccessManifest[];
  readonly previous: VerifiedContainerAccessManifest;
  readonly signer: SigningFixture;
}) {
  const { destination, originPath, previous, signer } = input;
  const body = createMoveBody(previous, destination, input.key);
  const { result } = await verifyContainerNextTransition({
    previous,
    body,
    signer,
    signerUserId: ADMIN_USER_ID,
    previousContainerPath: [...originPath, previous],
    destinationParentContainerPath: input.destinationPath ?? [destination],
    stateOverrides: {
      parentContainerId: body.parentContainerId,
      parentManifestHash: body.parentManifestHash,
      containerKeyEpochId: body.containerKeyEpochId,
      containerKeyPublicKey: body.containerKeyPublicKey,
    },
  });
  return result;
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
  const result = await verifyMove({
    previous: child,
    originPath: [root],
    destination: grandchild,
    destinationPath: [root, child, grandchild],
    key: { containerKeyEpochId: "child-key-epoch-2" },
    signer,
  });

  expectVerificationError(result, "object_mismatch");
});

test("verifyContainerAccessManifest rejects moves that desync epoch and key", async () => {
  const { destinationParent, originParent, signer } = await createMoveParents();
  const { container: previous } = await createAdminContainer(
    "moved-container",
    "moved-key-epoch-1",
    { parent: originParent, signer },
  );
  // An unchanged epoch that republishes a different wrapping key would send
  // descendants to a key the container's real KEK cannot open.
  const result = await verifyMove({
    previous,
    originPath: [originParent],
    destination: destinationParent,
    key: {
      containerKeyEpochId: previous.state.containerKeyEpochId ?? "",
      containerKeyPublicKey:
        containerWrappingPublicKeyForTest("unrelated-epoch"),
    },
    signer,
  });

  expectVerificationError(result, "key_epoch_reuse");
});

test("verifyContainerAccessManifest rejects container.move that reuses the previous KEK epoch and wrapping key", async () => {
  const { destinationParent, originParent, signer } = await createMoveParents();
  const previous = await createEmptyChildContainer(
    "child-container",
    "child-key-epoch-1",
    originParent,
    signer,
  );
  const result = await verifyMove({
    previous,
    originPath: [originParent],
    destination: destinationParent,
    key: {
      containerKeyEpochId: previous.state.containerKeyEpochId ?? "",
      containerKeyPublicKey: previous.state.containerKeyPublicKey ?? "",
    },
    signer,
  });

  expectVerificationError(result, "key_epoch_reuse");
});
