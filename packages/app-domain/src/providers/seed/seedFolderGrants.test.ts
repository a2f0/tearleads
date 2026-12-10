import { expect, test } from "bun:test";
import type { ContinuityFolder } from "../../document-types/continuity/continuityFolders";
import { hasFolderGrants } from "./seedFolderGrants";

function folder(
  name: string,
  overrides: Partial<ContinuityFolder> = {},
): ContinuityFolder {
  return {
    calendars: [],
    files: [],
    folders: [],
    grants: [],
    name,
    notes: [],
    ...overrides,
  };
}

test("hasFolderGrants detects direct and nested grants and ignores ungranted subtrees", () => {
  const direct = folder("Family", {
    grants: [{ access: "write", group: "Family" }],
    folders: [folder("Health")],
  });
  const nested = folder("Work", {
    folders: [
      folder("Projects", {
        folders: [
          folder("Shared", {
            grants: [{ access: "read", group: "Family" }],
          }),
        ],
      }),
    ],
  });
  const ungranted = folder("Private", {
    folders: [folder("Archive")],
  });

  expect(hasFolderGrants(direct)).toBe(true);
  expect(hasFolderGrants(direct.folders[0] as ContinuityFolder)).toBe(false);
  expect(hasFolderGrants(nested)).toBe(true);
  expect(hasFolderGrants(ungranted)).toBe(false);
});
