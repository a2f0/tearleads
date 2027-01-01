import { describe, expect, test } from "bun:test";
import { hasValidMethodPayload } from "./coLocatedRustEngineValidators";

function accepts(method: string, fields: Record<string, unknown>): boolean {
  return hasValidMethodPayload({ id: 1, method, ...fields }, method);
}

describe("the limits of worker messages", () => {
  test("a page is as large as the engine can count", () => {
    const window = (limit: number) =>
      accepts("listItemWindow", {
        input: {
          accessibleOrganizationIds: [],
          containerId: null,
          currentOrganizationId: null,
          documentsOnly: false,
          limit,
          offset: 0,
          sort: { direction: "asc", key: "name" },
          visibleForeignNames: [],
          visibleSystemSlots: [],
        },
      });
    expect(window(2 ** 32 - 1)).toBe(true);
    expect(window(2 ** 32)).toBe(false);
  });

  test("a list of organizations has an end", () => {
    const folders = (count: number) =>
      accepts("listRecoveryFolders", {
        accessibleOrganizationIds: Array.from(
          { length: count },
          (_, index) => `org-${index}`,
        ),
      });
    expect(folders(1_000)).toBe(true);
    expect(folders(1_001)).toBe(false);
  });

  test("the first fields of a document are texts, and the seed is the worker's own", () => {
    const open = (params: Record<string, unknown>) =>
      accepts("openDocumentSession", {
        params: { localId: "doc-1", ...params },
      });
    expect(open({ initialFields: { body: "", title: "Plan" } })).toBe(true);
    expect(open({ initialFields: { body: "", title: 7 } })).toBe(false);
    expect(open({ runtimePeerSeed: "seed" })).toBe(false);
  });
});
