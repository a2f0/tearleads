import { expect, test } from "bun:test";
import type { DocumentRow } from "@tearleads/client-sdk";
import {
  type ContactEntry,
  contactFieldsToEntry,
  readContactFields,
} from "../../document-types/contact/contactDocumentModel";
import { sameContactEntry } from "./contactSnapshot";

const row: DocumentRow = {
  id: "address",
  fields: { recordType: "postalAddress", postalCode: "00123" },
  createdBy: "author",
  createdAt: "time",
  updatedBy: "author",
  updatedAt: "time",
  createdByPeer: "1",
  updatedByPeer: "2",
  fieldEditors: { postalCode: "3" },
};
const unsettled = {
  documentId: "remote",
  status: "unsettled",
} as const;
const entry = contactFieldsToEntry("contact", readContactFields({}));

test("contact projection keeps hydration and remote identity distinct", () => {
  const hydrated = contactFieldsToEntry("contact", readContactFields({}), {
    rows: [row],
    documentId: "remote",
    serverCopy: unsettled,
  });
  expect(entry.rows).toBeUndefined();
  expect(hydrated.rows).toEqual([row]);
  expect(hydrated.documentId).toBe("remote");
  expect(hydrated.serverCopy).toEqual(unsettled);
});

test("snapshot equality observes hydration, sync identity and every row field", () => {
  expect(sameContactEntry(entry, { ...entry, rows: [] })).toBe(false);
  expect(sameContactEntry(entry, { ...entry, documentId: "remote" })).toBe(
    false,
  );
  const copies: ReadonlyArray<ContactEntry["serverCopy"]> = [
    { status: "none" },
    unsettled,
    { ...unsettled, documentId: "other" },
    { documentId: "remote", status: "complete", version: "first" },
    { documentId: "remote", status: "complete", version: "second" },
    { documentId: "other", status: "complete", version: "first" },
    undefined,
  ];
  for (const [index, left] of copies.entries()) {
    for (const [other, right] of copies.entries()) {
      expect(
        sameContactEntry(
          { ...entry, serverCopy: left && { ...left } },
          { ...entry, serverCopy: right },
        ),
      ).toBe(index === other);
    }
  }
  expect(sameContactEntry(entry, { ...entry, birthday: "1990-05-12" })).toBe(
    false,
  );
  const hydrated = { ...entry, rows: [row] };
  expect(
    sameContactEntry(hydrated, {
      ...entry,
      rows: [
        {
          ...row,
          fields: { ...row.fields },
          fieldEditors: { ...row.fieldEditors },
        },
      ],
    }),
  ).toBe(true);
  for (const patch of [
    { id: "other" },
    { fields: { ...row.fields, postalCode: "00124" } },
    { createdBy: "other" },
    { createdAt: "later" },
    { updatedBy: "other" },
    { updatedAt: "later" },
    { createdByPeer: "4" },
    { updatedByPeer: "4" },
    { fieldEditors: { postalCode: "4" } },
  ]) {
    expect(
      sameContactEntry(hydrated, { ...entry, rows: [{ ...row, ...patch }] }),
    ).toBe(false);
  }
});
