import { expect, test } from "bun:test";
import { deriveOrganizationMetadataContainerSystemSlot } from "../../organization/organizationSystemSlot";
import { containerWrappingPublicKeyForTest } from "../containerKek/containerWrapping.testFixtures";
import {
  createSingleUserContainerFixture,
  userGrant,
  verifyContainerCreateTransition,
} from "./containerAccessScenario.testFixtures";

test.each(["independent", "child", "foreign-slot"] as const)(
  "organization metadata topology: %s",
  async (kind) => {
    const { container: parent, signer } =
      await createSingleUserContainerFixture({
        containerId: "parent",
        userId: "owner",
        accessLevel: "admin",
      });
    const { result } = await verifyContainerCreateTransition({
      containerId: "metadata-root",
      organizationId: parent.state.organizationId,
      body: {
        containerKeyPublicKey:
          containerWrappingPublicKeyForTest("metadata-key"),
        eventType: "container.create",
        systemSlot: await deriveOrganizationMetadataContainerSystemSlot({
          organizationId:
            kind === "foreign-slot"
              ? "other-organization"
              : parent.state.organizationId,
        }),
        containerKeyEpochId: "metadata-key",
        metadataDocumentId: "metadata",
        parentContainerId: kind === "child" ? parent.state.containerId : null,
        parentManifestHash: kind === "child" ? parent.manifestHash : null,
        directGrants: [userGrant("owner", "admin")],
        referencedPrincipalHeads: [],
        referencedUserDeviceHeads: parent.state.referencedUserDeviceHeads,
      },
      signer,
      signerUserId: "owner",
      parentContainerPath: kind === "child" ? [parent] : [],
    });
    expect(result.ok).toBe(kind === "independent");
    if (!result.ok) expect(result.error.code).toBe("invalid_shape");
  },
);
