import { expect, test } from "bun:test";
import type { ContainerNode } from "@tearleads/client-sdk";
import { exportSubtree, selectExportFolder } from "./exportFolder";

const PENDING =
  "Some folder names have not reached this device yet; run the export again.";

function folder(
  id: string,
  parentId: string | null,
  name: string,
  extra: Partial<ContainerNode> = {},
): ContainerNode {
  return {
    id,
    metadataReady: true,
    name,
    organizationId: "org",
    parentId,
    ...extra,
  } as ContainerNode;
}

const root = folder("root", null, "");
const secrets = folder("secrets", "root", "matrix-secrets");
const prod = folder("prod", "secrets", "prod");
const trash = folder("trash", "root", "Trash", { systemSlot: "trash" });
const folders = [root, secrets, prod, trash];
const account = { folders, rootId: "root" };

test("picks a folder under the root by name, or any folder by ID", () => {
  expect(selectExportFolder(account, "matrix-secrets", "staging")).toBe(
    secrets,
  );
  expect(selectExportFolder(account, "prod", "staging")).toBe(prod);
});

test("refuses the root and system folders by ID", () => {
  for (const id of ["root", "trash"]) {
    expect(() => selectExportFolder(account, id, "staging")).toThrow(
      `${id} is your root or a system folder; pass a folder you made, such as the one a restore made.`,
    );
  }
  // A system folder's name never matches either.
  expect(() => selectExportFolder(account, "Trash", "staging")).toThrow(
    'No folder named "Trash" under your root on staging',
  );
});

test("lists the IDs when two folders share the name", () => {
  const twin = folder("twin", "root", "matrix-secrets");
  expect(() =>
    selectExportFolder(
      { ...account, folders: [...folders, twin] },
      "matrix-secrets",
      "staging",
    ),
  ).toThrow(
    '2 folders under your root are named "matrix-secrets"; pass one\'s ID with --name: secrets, twin.',
  );
});

test("a name that matches nothing says whether names are still arriving", () => {
  expect(() => selectExportFolder(account, "Missing", "staging")).toThrow(
    `No folder named "Missing" under your root on staging; pass --name with the folder's name or ID (tearleads ls lists them).`,
  );
  // Its placeholder name never matches, even when it happens to be the one.
  const placeholder = folder("new", "root", "matrix-secrets", {
    metadataReady: false,
  });
  expect(() =>
    selectExportFolder(
      { ...account, folders: [root, placeholder] },
      "matrix-secrets",
      "staging",
    ),
  ).toThrow(PENDING);
});

test("the subtree is parent first, without system folders, and complete", () => {
  const binned = folder("binned", "secrets", "Trash", { systemSlot: "trash" });
  expect(
    exportSubtree([...folders, binned], secrets).map(({ id }) => id),
  ).toEqual(["secrets", "prod"]);
  const pending = folder("deep", "prod", "", { metadataReady: false });
  expect(() => exportSubtree([...folders, pending], secrets)).toThrow(PENDING);
});
