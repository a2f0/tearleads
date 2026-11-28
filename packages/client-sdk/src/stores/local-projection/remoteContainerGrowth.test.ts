import { expect, test } from "bun:test";
import { organizationRosterProfileContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { hasRemoteBackedContainerMembershipGrowth } from "./remoteContainerGrowth";
import type { LocalProjectionSnapshot } from "./types";

function containerNode(input: {
  readonly effectiveAccessLevel: "admin" | "read" | "write";
  readonly id: string;
  readonly organizationId: string;
  readonly systemSlot: string | null;
}): LocalProjectionSnapshot["containers"][number] {
  return {
    effectiveAccessLevel: input.effectiveAccessLevel,
    id: input.id,
    metadataDocumentId: `metadata-${input.id}`,
    organizationId: input.organizationId,
    systemSlot: input.systemSlot,
  } as LocalProjectionSnapshot["containers"][number];
}

test("promoting a roster-profile container from read or write to admin registers as reconcilable growth", () => {
  const organizationId = "org-home";
  const rosterSlot =
    organizationRosterProfileContainerSystemSlot(organizationId);
  const previousRead = [
    containerNode({
      effectiveAccessLevel: "read",
      id: "roster-profiles",
      organizationId,
      systemSlot: rosterSlot,
    }),
  ];
  const nextWrite = [
    containerNode({
      effectiveAccessLevel: "write",
      id: "roster-profiles",
      organizationId,
      systemSlot: rosterSlot,
    }),
  ];
  const nextAdmin = [
    containerNode({
      effectiveAccessLevel: "admin",
      id: "roster-profiles",
      organizationId,
      systemSlot: rosterSlot,
    }),
  ];

  expect(
    hasRemoteBackedContainerMembershipGrowth(
      previousRead,
      nextWrite,
      organizationId,
      null,
    ),
  ).toBe(false);
  expect(
    hasRemoteBackedContainerMembershipGrowth(
      previousRead,
      nextAdmin,
      organizationId,
      null,
    ),
  ).toBe(true);
});
