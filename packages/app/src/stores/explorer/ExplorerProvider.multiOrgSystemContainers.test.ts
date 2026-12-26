import { expect, test } from "bun:test";
import { deriveOrganizationTrashSystemSlot } from "@tearleads/crypto";
import {
  createRootContainerNode,
  createSystemContainerNode,
  EXPLORER_TEST_ROSTER_SLOT,
} from "../../../test/helpers/explorer-store/containerNodeFixtures";
import {
  getExplorerSystemContainerId,
  getVisibleExplorerNodes,
} from "./ExplorerProvider";

const orgTrashNode = (
  id: string,
  organizationId: string,
  parentId: string,
  slot: string,
) => createSystemContainerNode(id, "Trash", slot, { organizationId, parentId });

test("explorer shows both organizations’ Trash folders with only the active slot registered", () => {
  const trashSystemSlot = deriveOrganizationTrashSystemSlot("work-org");

  expect(
    getVisibleExplorerNodes(
      [
        createRootContainerNode("personal-root", "personal-org"),
        orgTrashNode(
          "personal-trash",
          "personal-org",
          "personal-root",
          deriveOrganizationTrashSystemSlot("personal-org"),
        ),
        createRootContainerNode("work-root", "work-org"),
        orgTrashNode("work-trash", "work-org", "work-root", trashSystemSlot),
      ],
      new Set([trashSystemSlot]),
      "work-org",
    ).map((node) => node.id),
  ).toEqual(["personal-root", "personal-trash", "work-root", "work-trash"]);
});

test("explorer resolves same-slot trash by organization when requested", () => {
  const nodes = [
    orgTrashNode(
      "personal-trash",
      "personal-org",
      "personal-root",
      EXPLORER_TEST_ROSTER_SLOT,
    ),
    orgTrashNode(
      "work-trash",
      "work-org",
      "work-root",
      EXPLORER_TEST_ROSTER_SLOT,
    ),
  ];

  expect(
    getExplorerSystemContainerId(nodes, EXPLORER_TEST_ROSTER_SLOT, "work-org"),
  ).toBe("work-trash");
  expect(
    getExplorerSystemContainerId(
      nodes,
      EXPLORER_TEST_ROSTER_SLOT,
      "personal-org",
    ),
  ).toBe("personal-trash");
});

test("explorer resolves the active-root system container before an organization fallback", () => {
  expect(
    getExplorerSystemContainerId(
      [
        orgTrashNode(
          "stale-work-trash",
          "work-org",
          "stale-root",
          EXPLORER_TEST_ROSTER_SLOT,
        ),
        orgTrashNode(
          "active-work-trash",
          "work-org",
          "active-root",
          EXPLORER_TEST_ROSTER_SLOT,
        ),
      ],
      EXPLORER_TEST_ROSTER_SLOT,
      "work-org",
      "active-root",
    ),
  ).toBe("active-work-trash");
});
