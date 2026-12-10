import { expect, test } from "bun:test";
import type { ContainerNode } from "@tearleads/client-sdk";
import { keepassUuid } from "./entryFromPasscode";
import { type ExportedSnapshot, exportTree } from "./exportTree";

const VAULT = "00000000-0000-4000-8000-000000000001";
const EMAIL = "00000000-0000-4000-8000-000000000002";
const WORK = "00000000-0000-4000-8000-000000000003";

function folder(id: string, parentId: string, name: string): ContainerNode {
  return { id, metadataReady: true, name, parentId } as ContainerNode;
}

function snapshot(
  kind: string,
  title: string,
  fields: Record<string, string> = { title },
  attachments = 0,
): ExportedSnapshot {
  return {
    attachments: Array.from({ length: attachments }, () => ({})),
    documentId: `00000000-0000-4000-8000-0000000001${title.length}0`,
    documentKind: kind,
    rows: [{ fields: { name: "PIN", protected: "true", value: "1" } }],
    structuredFields: fields,
    title,
  } as unknown as ExportedSnapshot;
}

const subtree = [
  folder(VAULT, "root", "Family Vault"),
  folder(EMAIL, VAULT, "Email"),
  folder(WORK, EMAIL, "Work"),
];

test("each folder is a group and each passcode an entry, keyed by their IDs", () => {
  const exported = exportTree(
    subtree,
    new Map([
      [VAULT, [snapshot("passcode", "Bank"), snapshot("env_file", "app.env")]],
      [WORK, [snapshot("passcode", "Mail", { title: "Mail" }, 2)]],
    ]),
  );
  expect(exported.folder.id).toBe(VAULT);
  expect(exported.counts).toEqual({
    attachments: 2,
    folders: 3,
    notPasscodes: 1,
    passcodes: 2,
  });
  expect(exported.problems).toEqual([]);
  const { root } = exported;
  expect(root.id).toBe(keepassUuid(VAULT));
  expect(root.entries.map(({ title }) => title)).toEqual(["Bank"]);
  expect(root.entries[0]?.customFields).toEqual([
    { name: "PIN", protected: true, value: "1" },
  ]);
  const work = root.groups[0]?.groups[0];
  expect(root.groups.map(({ name }) => name)).toEqual(["Email"]);
  expect(work).toMatchObject({ id: keepassUuid(WORK), name: "Work" });
  expect(work?.entries.map(({ title }) => title)).toEqual(["Mail"]);
});

test("lists each passcode it cannot write by its path, and leaves it out", () => {
  const exported = exportTree(
    subtree,
    new Map([
      [
        WORK,
        [
          snapshot("passcode", "Bad expiry", { expirationDate: "2027-02-30" }),
          snapshot("passcode", "Good"),
        ],
      ],
    ]),
  );
  expect(exported.problems).toEqual([
    "Email/Work/Bad expiry: its expiry date is not a YYYY-MM-DD date.",
  ]);
  expect(exported.counts.passcodes).toBe(1);
  expect(exported.root.groups[0]?.groups[0]?.entries).toHaveLength(1);
});

test("refuses an empty subtree", () => {
  expect(() => exportTree([], new Map())).toThrow("The export has no folder.");
});
