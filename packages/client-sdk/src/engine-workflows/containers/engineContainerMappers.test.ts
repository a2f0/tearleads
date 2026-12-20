import { expect, test } from "bun:test";
import type { EngineWasmContainerSummary } from "@tearleads/core/engine-wasm";
import {
  deriveOrganizationMetadataContainerSystemSlot,
  deriveOrganizationTrashSystemSlot,
} from "@tearleads/crypto";
import { mapEngineContainersToExplorerNodes } from "./engineContainerMappers";

const ORGANIZATION_ID = "org-alice";
const NAMES = await deriveOrganizationMetadataContainerSystemSlot({
  organizationId: ORGANIZATION_ID,
});
const TRASH = deriveOrganizationTrashSystemSlot(ORGANIZATION_ID);

const root: EngineWasmContainerSummary = {
  displayName: "/",
  effectiveAccessLevel: "admin",
  icon: null,
  id: "root",
  localUpdatedAt: "2026-04-07T00:00:00.000Z",
  metadataDocumentId: "root-name",
  organizationId: ORGANIZATION_ID,
  parentId: null,
  rootLaneMember: true,
  systemSlot: null,
};

function shown(...folders: ReadonlyArray<Partial<EngineWasmContainerSummary>>) {
  const nodes = mapEngineContainersToExplorerNodes(
    folders.map((folder) => ({ ...root, ...folder })),
  );
  return nodes.map((node) => [node.id, node.systemSlot ?? null]);
}

test("a folder that only the listing calls the folder of group names is not listed", () => {
  const names = { id: "names", systemSlot: NAMES };
  expect(shown({ ...names, claimedSystemSlot: NAMES }, {})).toEqual([
    ["root", null],
  ]);
  expect(shown(names, {})).toEqual([
    ["names", NAMES],
    ["root", null],
  ]);
});

test("a folder with any other claim stays an ordinary folder", () => {
  const folder = { id: "folder", parentId: "root" };
  expect(shown({}, { ...folder, claimedSystemSlot: TRASH })).toEqual([
    ["root", null],
    ["folder", null],
  ]);
});
