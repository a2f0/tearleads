import { describe, expect, test } from "bun:test";
import {
  deriveOrganizationSystemSlot,
  deriveOrganizationTrashSystemSlot,
  organizationRosterProfileContainerSystemSlot,
} from "@tearleads/crypto";
import type { ContainerSystemSlot } from "@tearleads/validators/containerSystemSlot";
import { CONTACTS_CONTAINER_NAME } from "../systemContainers";
import {
  findRestoredSyncedContactsNode,
  type RestoredContactsLookupNode,
} from "./restoredSyncedContacts";

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const ROOT_ID = "root-container-1";
const EXCLUDE_V1_SLOT =
  "sys_v1_1111111111111111111111111111111111111111111" as ContainerSystemSlot;
const RESTORED_V2_SLOT =
  "sys_v1_2222222222222222222222222222222222222222222" as ContainerSystemSlot;

function makeNode(
  overrides: Partial<RestoredContactsLookupNode> = {},
): RestoredContactsLookupNode {
  return {
    id: "contacts-v2",
    name: CONTACTS_CONTAINER_NAME,
    organizationId: ORG_ID,
    parentId: ROOT_ID,
    syncState: { status: "synced" },
    systemSlot: RESTORED_V2_SLOT,
    ...overrides,
  };
}

describe("findRestoredSyncedContactsNode", () => {
  test("matches a synced v2 Contacts node directly under rootContainerId", () => {
    const node = makeNode();
    expect(
      findRestoredSyncedContactsNode([node], EXCLUDE_V1_SLOT, ORG_ID, ROOT_ID),
    ).toBe(node);
  });

  test("returns null when rootContainerId is missing", () => {
    const node = makeNode();
    expect(
      findRestoredSyncedContactsNode([node], EXCLUDE_V1_SLOT, ORG_ID, null),
    ).toBeNull();
    expect(
      findRestoredSyncedContactsNode(
        [node],
        EXCLUDE_V1_SLOT,
        ORG_ID,
        undefined,
      ),
    ).toBeNull();
  });

  test("ignores nodes outside the verified root, local-only nodes, wrong names, or excluded/empty slots", () => {
    const candidates: RestoredContactsLookupNode[] = [
      makeNode({ id: "wrong-parent", parentId: "other-root" }),
      makeNode({ id: "nested-child", parentId: "subfolder-1" }),
      makeNode({ id: "local-only", syncState: { status: "local-only" } }),
      makeNode({ id: "excluded-v1", systemSlot: EXCLUDE_V1_SLOT }),
      makeNode({ id: "no-slot", systemSlot: null }),
      makeNode({ id: "wrong-name", name: "Not Contacts" }),
    ];
    expect(
      findRestoredSyncedContactsNode(
        candidates,
        EXCLUDE_V1_SLOT,
        ORG_ID,
        ROOT_ID,
      ),
    ).toBeNull();
  });

  test("ignores reserved organization system slots even when named Contacts", () => {
    const reservedSlots: ContainerSystemSlot[] = [
      deriveOrganizationTrashSystemSlot(ORG_ID),
      organizationRosterProfileContainerSystemSlot(ORG_ID),
      deriveOrganizationSystemSlot({
        namespace: "tearleads.organization-metadata",
        organizationId: ORG_ID,
      }),
    ];
    const candidates = reservedSlots.map((systemSlot, index) =>
      makeNode({ id: `reserved-${index}`, systemSlot }),
    );
    expect(
      findRestoredSyncedContactsNode(
        candidates,
        EXCLUDE_V1_SLOT,
        ORG_ID,
        ROOT_ID,
      ),
    ).toBeNull();
  });
});
