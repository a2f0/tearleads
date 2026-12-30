import { expect, mock, test } from "bun:test";
import type { ContainerNode } from "@tearleads/client-sdk";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { findOrganizationSystemContainer } from "./rosterProfile";

const ORGANIZATION_ID = "00000000-0000-4000-8000-000000000001";
const SLOT = "roster-profile-slot" as ContainerSystemSlot;

function store(nodes: ReadonlyArray<Partial<ContainerNode>>) {
  return {
    ensureSystemContainer: mock(() => Promise.resolve(null)),
    getSnapshot: () => ({ nodes }),
  };
}

const node = (input: Partial<ContainerNode>) => ({
  organizationId: ORGANIZATION_ID,
  parentId: null,
  systemSlot: SLOT,
  ...input,
});

test("finding an absent system container returns null and never provisions it", () => {
  const containers = store([
    node({ id: "other", systemSlot: "other-slot" as ContainerSystemSlot }),
  ]);
  expect(
    findOrganizationSystemContainer({
      containerStore: containers as never,
      organizationId: ORGANIZATION_ID,
      systemSlot: SLOT,
    }),
  ).toBeNull();
  expect(containers.ensureSystemContainer).toHaveBeenCalledTimes(0);
});

test("finding matches only an independent organization root for the scoped org", () => {
  const child = node({ id: "child", parentId: "org-root" });
  const foreignRoot = node({ id: "foreign", organizationId: "org-other" });
  const root = node({ id: "root", parentId: null });

  expect(
    findOrganizationSystemContainer({
      containerStore: store([child, foreignRoot]) as never,
      organizationId: ORGANIZATION_ID,
      systemSlot: SLOT,
    }),
  ).toBeNull();

  expect(
    findOrganizationSystemContainer({
      containerStore: store([child, foreignRoot, root]) as never,
      organizationId: ORGANIZATION_ID,
      systemSlot: SLOT,
    }),
  ).toBe(root as never);
});
