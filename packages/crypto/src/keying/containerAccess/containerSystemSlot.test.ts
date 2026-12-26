import { expect, test } from "bun:test";
import { createReferencedUserDeviceHead } from "../containerKek/containerUserRecipientKey.testFixtures";
import { containerWrappingPublicKeyForTest } from "../containerKek/containerWrapping.testFixtures";
import {
  computeAccessManifestHash,
  deriveContainerAccessManifest,
} from "../index";
import {
  createMoveBody,
  createSingleUserContainerFixture,
  userGrant,
  verifyContainerCreateTransition,
  verifyContainerNextTransition,
} from "./containerAccessScenario.testFixtures";
import type { ContainerCreateAccessEventBody } from "./containerAccessTypes";

const SLOT = `sys_v1_${"a".repeat(43)}`;

function systemSlotCreateBody(input: {
  readonly systemSlot: string | null;
  readonly parentContainerId: string | null;
  readonly parentManifestHash: string | null;
  readonly directGrants: ContainerCreateAccessEventBody["directGrants"];
  readonly referencedUserDeviceHeads: ContainerCreateAccessEventBody["referencedUserDeviceHeads"];
}): ContainerCreateAccessEventBody {
  return {
    containerKeyPublicKey: containerWrappingPublicKeyForTest("key-1"),
    eventType: "container.create",
    systemSlot: input.systemSlot,
    containerKeyEpochId: "key-1",
    metadataDocumentId: "metadata",
    parentContainerId: input.parentContainerId,
    parentManifestHash: input.parentManifestHash,
    directGrants: input.directGrants,
    referencedPrincipalHeads: [],
    referencedUserDeviceHeads: input.referencedUserDeviceHeads,
  };
}

test.each(["root", "grandchild", "truncated-grandchild"] as const)(
  "a system slot cannot be created as a %s",
  async (kind) => {
    const { container: root, signer } = await createSingleUserContainerFixture({
      containerId: "root",
      userId: "owner",
      accessLevel: "admin",
    });
    const { container: parent } = await createSingleUserContainerFixture({
      containerId: "parent",
      userId: "owner",
      accessLevel: "admin",
      parent: root,
      signer,
    });
    const { result } = await verifyContainerCreateTransition({
      containerId: "system",
      organizationId: root.state.organizationId,
      body: systemSlotCreateBody({
        systemSlot: SLOT,
        parentContainerId: kind === "root" ? null : parent.state.containerId,
        parentManifestHash: kind === "root" ? null : parent.manifestHash,
        directGrants: [userGrant("owner", "admin")],
        referencedUserDeviceHeads: root.state.referencedUserDeviceHeads,
      }),
      signer,
      signerUserId: "owner",
      parentContainerPath:
        kind === "root"
          ? []
          : kind === "grandchild"
            ? [root, parent]
            : [parent],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("invalid_shape");
      expect(result.error.message).toBe(
        kind === "root"
          ? "root containers cannot have a system slot"
          : "system container parent must be a root",
      );
    }
  },
);

for (const accessLevel of ["write", "admin"] as const) {
  for (const systemSlot of [null, SLOT]) {
    test(`a ${accessLevel} member creates a ${systemSlot === null ? "normal" : "system"} container`, async () => {
      const { container: parent, signer } =
        await createSingleUserContainerFixture({
          containerId: "root",
          userId: "member",
          accessLevel,
          extraGrants: [userGrant("owner", "admin")],
          signerUserId: "owner",
        });
      const { state, manifest, result } = await verifyContainerCreateTransition(
        {
          containerId: "child",
          organizationId: parent.state.organizationId,
          body: systemSlotCreateBody({
            systemSlot,
            parentContainerId: "root",
            parentManifestHash: parent.manifestHash,
            // Shared system containers remain legitimate destinations.
            directGrants: [userGrant("peer", "read")],
            referencedUserDeviceHeads: [
              await createReferencedUserDeviceHead("peer"),
            ],
          }),
          signer,
          signerUserId: "member",
          parentContainerPath: [parent],
        },
      );
      expect(result.ok).toBe(systemSlot === null || accessLevel === "admin");
      if (!result.ok) expect(result.error.code).toBe("unauthorized");
      if (result.ok && accessLevel === "admin") {
        const moveBody = createMoveBody(result.value, parent, {
          containerKeyEpochId: "key-2",
          keyringHash: "a".repeat(64),
          predecessorBridgeHash: "b".repeat(64),
        });
        const { result: checkedMove } = await verifyContainerNextTransition({
          previous: result.value,
          body: moveBody,
          signer,
          signerUserId: "member",
          previousContainerPath: [parent, result.value],
          destinationParentContainerPath: [parent],
          stateOverrides: {
            containerKeyEpochId: "key-2",
            containerKeyPublicKey: containerWrappingPublicKeyForTest("key-2"),
          },
        });
        expect(checkedMove.ok).toBe(systemSlot === null);
        if (!checkedMove.ok)
          expect(checkedMove.error.message).toBe(
            "root and system containers cannot move",
          );
      }
      const other = await deriveContainerAccessManifest({
        ...state,
        systemSlot: systemSlot === null ? SLOT : null,
      });
      expect(await computeAccessManifestHash(other)).not.toBe(
        await computeAccessManifestHash(manifest),
      );
    });
  }
}

test("a system slot child cannot be created under a metadata root", async () => {
  const { container: metadataRoot, signer } =
    await createSingleUserContainerFixture({
      containerId: "metadata-root",
      userId: "owner",
      accessLevel: "admin",
      systemSlot: `sys_v1_${"m".repeat(43)}`,
    });
  const { result } = await verifyContainerCreateTransition({
    containerId: "system-under-metadata",
    organizationId: metadataRoot.state.organizationId,
    body: systemSlotCreateBody({
      systemSlot: SLOT,
      parentContainerId: metadataRoot.state.containerId,
      parentManifestHash: metadataRoot.manifestHash,
      directGrants: [userGrant("owner", "admin")],
      referencedUserDeviceHeads: metadataRoot.state.referencedUserDeviceHeads,
    }),
    signer,
    signerUserId: "owner",
    parentContainerPath: [metadataRoot],
  });
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error.code).toBe("invalid_shape");
    expect(result.error.message).toBe(
      "system container parent must be a data root",
    );
  }
});
