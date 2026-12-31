import { expect, test } from "bun:test";
import { isCoLocatedRustEngineRequest } from "../protocol/coLocatedRustEngineProtocol";

const FOLDER = {
  containerId: "folder",
  currentOrganizationId: null,
  limit: 0,
  offset: 0,
  sort: { direction: "asc", key: "name" },
};

const accepts = (input: unknown) =>
  isCoLocatedRustEngineRequest({ id: 1, input, method: "listItemWindow" });

test("a page of a folder, or of the documents that no folder shows, is asked for", () => {
  expect(accepts(FOLDER)).toBe(true);
  expect(
    accepts({
      accessibleOrganizationIds: ["org-1"],
      containerId: null,
      currentOrganizationId: "org-1",
      documentKind: "note",
      documentsOnly: true,
      limit: 200,
      offset: 4_000,
      sort: { direction: "desc", key: "modified" },
      visibleForeignNames: ["Contacts"],
      visibleSystemSlots: ["trash"],
    }),
  ).toBe(true);
});

test("a page that is not asked for properly is refused", () => {
  expect(accepts(undefined)).toBe(false);
  for (const wrong of [
    { containerId: "" },
    { containerId: undefined },
    { limit: -1 },
    { limit: undefined },
    { offset: 1.5 },
    { sort: { direction: "asc", key: "size" } },
    { sort: { direction: "up", key: "name" } },
    { sort: undefined },
    { documentKind: 7 },
    { documentsOnly: "yes" },
    { accessibleOrganizationIds: [""] },
    { currentOrganizationId: 7 },
    { visibleForeignNames: "Contacts" },
    { visibleSystemSlots: [7] },
  ]) {
    expect([wrong, accepts({ ...FOLDER, ...wrong })]).toEqual([wrong, false]);
  }
});
