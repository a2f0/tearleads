import { expect, test } from "bun:test";
import {
  deriveOrganizationMetadataContainerSystemSlot,
  deriveOrganizationRosterProfileContainerSystemSlot,
} from "../../organization/organizationSystemSlot";
import { containerWrappingPublicKeyForTest } from "../containerKek/containerWrapping.testFixtures";
import {
  createSingleUserContainerFixture,
  userGrant,
  verifyContainerCreateTransition,
} from "./containerAccessScenario.testFixtures";

test.each([
  ["metadata", "independent"],
  ["metadata", "child"],
  ["metadata", "foreign-slot"],
  ["roster-profiles", "independent"],
  ["roster-profiles", "child"],
  ["roster-profiles", "foreign-slot"],
] as const)(
  "reserved system root topology: %s (%s)",
  async (slotKind, kind) => {
    const { container: parent, signer } =
      await createSingleUserContainerFixture({
        containerId: "parent",
        userId: "owner",
        accessLevel: "admin",
      });
    const slotOrgId =
      kind === "foreign-slot"
        ? "other-organization"
        : parent.state.organizationId;
    const systemSlot =
      slotKind === "metadata"
        ? await deriveOrganizationMetadataContainerSystemSlot({
            organizationId: slotOrgId,
          })
        : await deriveOrganizationRosterProfileContainerSystemSlot({
            organizationId: slotOrgId,
          });
    const { result } = await verifyContainerCreateTransition({
      containerId: `${slotKind}-root`,
      organizationId: parent.state.organizationId,
      body: {
        containerKeyPublicKey:
          containerWrappingPublicKeyForTest("metadata-key"),
        eventType: "container.create",
        systemSlot,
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
