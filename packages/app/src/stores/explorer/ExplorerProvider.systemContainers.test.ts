import { expect, test } from "bun:test";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import {
  createContainerNode,
  createLocalOnlyContainerNode,
  createRootContainerNode,
  createSystemContainerNode,
  EXPLORER_TEST_CONTACTS_SLOT,
  EXPLORER_TEST_ROSTER_SLOT,
  EXPLORER_TEST_TRASH_SLOT,
} from "../../../test/helpers/explorer-store/containerNodeFixtures";
import {
  canProvisionExplorerSystemContainers,
  getExplorerSystemContainerId,
  getVisibleExplorerNodes,
} from "./ExplorerProvider";

const standardOrgNodes = (trashSlot: string) => [
  createRootContainerNode("root-container"),
  createSystemContainerNode(
    "contacts-container",
    "Contacts",
    EXPLORER_TEST_CONTACTS_SLOT,
  ),
  createSystemContainerNode("trash-container", "Trash", trashSlot),
  createSystemContainerNode(
    "roster-profile-container",
    "Roster Profiles",
    EXPLORER_TEST_ROSTER_SLOT,
  ),
];

test("explorer only shows user-facing system containers", () => {
  expect(
    getVisibleExplorerNodes(
      [
        ...standardOrgNodes(EXPLORER_TEST_TRASH_SLOT),
        createSystemContainerNode(
          "spoofed-contacts-container",
          "Contacts",
          "sys_v1_ddddddddddddddddddddddddddddddddddddddddddd",
        ),
      ],
      new Set([EXPLORER_TEST_CONTACTS_SLOT, EXPLORER_TEST_TRASH_SLOT]),
    ).map((node) => node.id),
  ).toEqual(["root-container", "contacts-container", "trash-container"]);
});

test("explorer shows shared Contacts by name and shared Trash by organization slot", () => {
  const sharedChild = {
    organizationId: "owner-org",
    parentId: "shared-root-container",
  };
  expect(
    getVisibleExplorerNodes(
      [
        createRootContainerNode("shared-root-container", "owner-org", {
          name: "Shared Root",
        }),
        createSystemContainerNode(
          "peer-contacts-container",
          "Contacts",
          "owner-contacts-slot",
          sharedChild,
        ),
        createSystemContainerNode(
          "peer-trash-container",
          "Trash",
          deriveOrganizationTrashSystemSlot("owner-org"),
          sharedChild,
        ),
        createSystemContainerNode(
          "peer-roster-profile-container",
          "Roster Profiles",
          "owner-roster-slot",
          sharedChild,
        ),
        createSystemContainerNode(
          "same-org-trash-spoof",
          "Trash",
          "same-org-spoof-slot",
          {
            organizationId: "viewer-org",
            parentId: "shared-root-container",
          },
        ),
      ],
      new Set([EXPLORER_TEST_CONTACTS_SLOT, EXPLORER_TEST_TRASH_SLOT]),
      "viewer-org",
    ).map((node) => node.id),
  ).toEqual([
    "shared-root-container",
    "peer-contacts-container",
    "peer-trash-container",
  ]);
});

test("explorer keeps named user-facing system containers before visible slots resolve", () => {
  expect(
    getVisibleExplorerNodes(
      standardOrgNodes(deriveOrganizationTrashSystemSlot("org-1")),
    ).map((node) => node.id),
  ).toEqual(["root-container", "contacts-container", "trash-container"]);
});

test("explorer node helpers tolerate nullish node snapshots", () => {
  expect(getVisibleExplorerNodes(null)).toEqual([]);
  expect(getVisibleExplorerNodes(undefined)).toEqual([]);
  expect(
    getExplorerSystemContainerId(null, EXPLORER_TEST_ROSTER_SLOT),
  ).toBeNull();
  expect(
    getExplorerSystemContainerId(undefined, EXPLORER_TEST_ROSTER_SLOT),
  ).toBeNull();
});

test("explorer system container provisioning tolerates nullish node snapshots", () => {
  expect(
    canProvisionExplorerSystemContainers({
      isAuthenticated: false,
      nodes: null,
      organizationId: null,
      rootContainerId: null,
    }),
  ).toBe(true);
  expect(
    canProvisionExplorerSystemContainers({
      isAuthenticated: true,
      nodes: null,
      organizationId: "org-1",
      rootContainerId: "root-container",
    }),
  ).toBe(false);
  expect(
    canProvisionExplorerSystemContainers({
      isAuthenticated: true,
      nodes: undefined,
      organizationId: "org-1",
      rootContainerId: "root-container",
    }),
  ).toBe(false);
});

test("explorer system container provisioning requires the authenticated root node", () => {
  expect(
    canProvisionExplorerSystemContainers({
      isAuthenticated: true,
      nodes: [createRootContainerNode("root-container")],
      organizationId: "org-1",
      rootContainerId: "root-container",
    }),
  ).toBe(true);
  expect(
    canProvisionExplorerSystemContainers({
      isAuthenticated: true,
      nodes: [createRootContainerNode("shared-root-container", "org-2")],
      organizationId: "org-1",
      rootContainerId: "root-container",
    }),
  ).toBe(false);
});

test("explorer system container provisioning accepts the active root before org metadata converges", () => {
  expect(
    canProvisionExplorerSystemContainers({
      isAuthenticated: true,
      nodes: [
        createLocalOnlyContainerNode("root-container", {
          name: "/",
          organizationId: "local-org",
          parentId: null,
        }),
      ],
      organizationId: "org-1",
      rootContainerId: "root-container",
    }),
  ).toBe(true);
});

test("explorer resolves system containers by slot", () => {
  expect(
    getExplorerSystemContainerId(
      [
        createSystemContainerNode(
          "contacts-container",
          "Contacts",
          EXPLORER_TEST_CONTACTS_SLOT,
        ),
        createSystemContainerNode(
          "trash-container",
          "Trash",
          EXPLORER_TEST_ROSTER_SLOT,
        ),
      ],
      EXPLORER_TEST_CONTACTS_SLOT,
    ),
  ).toBe("contacts-container");
});

test("explorer resolves system containers under the active root before org metadata converges", () => {
  expect(
    getExplorerSystemContainerId(
      [
        createSystemContainerNode(
          "personal-contacts",
          "Contacts",
          EXPLORER_TEST_CONTACTS_SLOT,
          { organizationId: "personal-org", parentId: "personal-root" },
        ),
        createLocalOnlyContainerNode("work-contacts", {
          name: "Contacts",
          organizationId: "local-org",
          parentId: "work-root",
          systemSlot: EXPLORER_TEST_CONTACTS_SLOT,
        }),
      ],
      EXPLORER_TEST_CONTACTS_SLOT,
      "work-org",
      "work-root",
    ),
  ).toBe("work-contacts");
});

test("explorer resolves the trash system container from system nodes", () => {
  expect(
    getExplorerSystemContainerId(
      [
        createRootContainerNode("root-container"),
        createSystemContainerNode(
          "trash-container",
          "Trash",
          EXPLORER_TEST_ROSTER_SLOT,
        ),
      ],
      EXPLORER_TEST_ROSTER_SLOT,
    ),
  ).toBe("trash-container");
});

test("explorer resolves local-only trash containers", () => {
  expect(
    getExplorerSystemContainerId(
      [
        createLocalOnlyContainerNode("trash-container", {
          name: "Trash",
          systemSlot: EXPLORER_TEST_ROSTER_SLOT,
        }),
      ],
      EXPLORER_TEST_ROSTER_SLOT,
    ),
  ).toBe("trash-container");
});

test("system container provisioning rejects an organization metadata root", () => {
  expect(
    canProvisionExplorerSystemContainers({
      isAuthenticated: true,
      nodes: [
        createRootContainerNode("metadata-root", "org-1", {
          name: "Organization Metadata",
          systemSlot: "sys_v1_org_metadata",
        }),
      ],
      organizationId: "org-1",
      rootContainerId: "metadata-root",
    }),
  ).toBe(false);
});

test("Explorer hides unhydrated folders and their descendants until metadata arrives", () => {
  const root = createRootContainerNode("pending-root", "org", {
    metadataReady: false,
  });
  const child = createContainerNode("child", {
    metadataReady: true,
    name: "Ready child",
    organizationId: "org",
    parentId: root.id,
  });
  expect(getVisibleExplorerNodes([root, child])).toEqual([]);
  expect(
    getVisibleExplorerNodes([root, child], undefined, undefined, true),
  ).toEqual([root, child]);
  expect(
    getVisibleExplorerNodes([{ ...root, metadataReady: true }, child]).map(
      (node) => node.id,
    ),
  ).toEqual([root.id, child.id]);
});
