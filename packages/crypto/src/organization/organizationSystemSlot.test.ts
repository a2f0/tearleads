import { expect, test } from "bun:test";
import { isContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import {
  deriveOrganizationMetadataContainerSystemSlot,
  deriveOrganizationRosterProfileContainerSystemSlot,
  deriveOrganizationTrashSystemSlot,
  listsContainerHeldDocuments,
  organizationRosterProfileContainerSystemSlot,
} from "./organizationSystemSlot";

const ORGANIZATION_ID = "00000000-0000-4000-8000-000000000001";

test("organization system slots retain their deterministic namespaces", async () => {
  expect(
    await deriveOrganizationRosterProfileContainerSystemSlot({
      organizationId: ORGANIZATION_ID,
    }),
  ).toBe("sys_v1_JD38_d_o8HZoET2G7K6ga0Xop6qjTqT0h1w4fb2RK4c");
  expect(deriveOrganizationTrashSystemSlot(ORGANIZATION_ID)).toBe(
    "sys_v1_QN6iwXZi76J5Y-QeG2fCqFuf649c4_hcwfmCxceaLDM",
  );
  expect(
    await deriveOrganizationMetadataContainerSystemSlot({
      organizationId: ORGANIZATION_ID,
    }),
  ).toBe("sys_v1_vPgWEmQY7pwEgVLirgGJ3M9J3esua5Yxs1t0F0kCB8o");
});

test("derived organization slots satisfy the wire schema", async () => {
  expect(
    isContainerSystemSlot(
      await deriveOrganizationRosterProfileContainerSystemSlot({
        organizationId: crypto.randomUUID(),
      }),
    ),
  ).toBe(true);
});

test("listsContainerHeldDocuments gates roster-profile listings on admin access", () => {
  const rosterSlot =
    organizationRosterProfileContainerSystemSlot(ORGANIZATION_ID);
  expect(
    listsContainerHeldDocuments({
      effectiveAccessLevel: "admin",
      organizationId: ORGANIZATION_ID,
      systemSlot: rosterSlot,
    }),
  ).toBe(true);
  expect(
    listsContainerHeldDocuments({
      effectiveAccessLevel: "write",
      organizationId: ORGANIZATION_ID,
      systemSlot: rosterSlot,
    }),
  ).toBe(false);
  expect(
    listsContainerHeldDocuments({
      effectiveAccessLevel: "read",
      organizationId: ORGANIZATION_ID,
      systemSlot: rosterSlot,
    }),
  ).toBe(false);
  expect(
    listsContainerHeldDocuments({
      effectiveAccessLevel: "read",
      organizationId: ORGANIZATION_ID,
      systemSlot: null,
    }),
  ).toBe(true);
});
