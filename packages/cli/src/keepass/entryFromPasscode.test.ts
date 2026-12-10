import { describe, expect, test } from "bun:test";
import type { KeepassEntry } from "@tearleads/keepass";
import {
  entryFromPasscode,
  keepassUuid,
  type PasscodeDocument,
  type PasscodeEntry,
} from "./entryFromPasscode";
import { passcodeFromEntry } from "./passcodeFromEntry";

const restored: KeepassEntry = {
  attachments: [],
  createdAt: "2025-02-01T08:00:00.000Z",
  customFields: [
    { name: "otp", protected: true, value: "otpauth://totp/Mail:alice" },
    { name: "Account number", protected: false, value: "12-34" },
    { name: "PIN", protected: true, value: "4321" },
  ],
  expiresAt: new Date(2027, 0, 31, 23, 59, 59).toISOString(),
  historyCount: 0,
  id: "bWFpbGVudHJ5dXVpZDAwMQ==",
  modifiedAt: "2026-06-01T12:00:00.000Z",
  notes: "line one\nline two",
  password: "s3cret",
  tags: ["email", "work"],
  title: "Mail",
  url: "https://mail.example.com",
  username: "alice@example.com",
};

function entryOf(result: PasscodeEntry) {
  if (result.status !== "entry") throw new Error(result.problem);
  return result.entry;
}

const DOCUMENT_ID = "0f1e2d3c-4b5a-4697-8877-665544332211";

function passcode(
  fields: Record<string, string>,
  rows: Record<string, string>[] = [],
): PasscodeDocument {
  return { documentId: DOCUMENT_ID, fields, rows };
}

describe("entryFromPasscode", () => {
  test("writes a restored entry back as it was, with its UUID", () => {
    const { attachments, historyCount, modifiedAt, ...expected } = restored;
    const content = passcodeFromEntry(restored);
    const document = passcode(
      content.fields as Record<string, string>,
      content.rows.map((row) => ({ ...row })),
    );
    expect(entryOf(entryFromPasscode(document))).toEqual(expected);
  });

  test("ends an expiry date at its last second here, where the app still shows it as good", () => {
    const entry = entryOf(
      entryFromPasscode(passcode({ expirationDate: "2027-02-28" })),
    );
    expect(entry.expiresAt).toBe(
      new Date(2027, 1, 28, 23, 59, 59).toISOString(),
    );
    expect(
      passcodeFromEntry({ ...restored, ...entry, id: "x" }).fields,
    ).toMatchObject({ expirationDate: "2027-02-28" });
  });

  test("keeps a year before 100 as it is", () => {
    const entry = entryOf(
      entryFromPasscode(passcode({ expirationDate: "0099-01-31" })),
    );
    expect(new Date(entry.expiresAt ?? "").getFullYear()).toBe(99);
    expect(
      passcodeFromEntry({ ...restored, ...entry, id: "x" }).fields,
    ).toMatchObject({ expirationDate: "0099-01-31" });
  });

  test("refuses an expiry the app flags as not a date", () => {
    for (const expirationDate of ["2027-02-30", "31/01/2027", " 2027-01-31"]) {
      expect(entryFromPasscode(passcode({ expirationDate }))).toEqual({
        problem: "its expiry date is not a YYYY-MM-DD date",
        status: "unwritable",
      });
    }
  });

  test("refuses a protected flag the app flags as invalid", () => {
    for (const flag of ["yes", "TRUE", "false"]) {
      const rows = [
        { name: "Account number", protected: "", value: "12-34" },
        { name: "PIN", protected: flag, value: "4321" },
      ];
      expect(entryFromPasscode(passcode({ title: "Bank" }, rows))).toEqual({
        problem: `its attribute "PIN" is marked protected as "${flag}", not "true" or blank`,
        status: "unwritable",
      });
    }
  });

  test("a typed-in passcode takes its own ID, and no creation time or blank rows", () => {
    const entry = entryOf(
      entryFromPasscode(
        passcode(
          {
            sourceId: "matrix-secrets:prod/AuthKey.p8",
            tags: " a ;b,, c ",
            title: "AuthKey.p8",
          },
          [
            { name: "", value: "" },
            { name: "Contents", protected: "true", value: "key" },
          ],
        ),
      ),
    );
    expect(entry).toEqual({
      createdAt: null,
      customFields: [{ name: "Contents", protected: true, value: "key" }],
      expiresAt: null,
      id: Buffer.from(DOCUMENT_ID.replaceAll("-", ""), "hex").toString(
        "base64",
      ),
      notes: "",
      password: "",
      tags: ["a", "b", "c"],
      title: "AuthKey.p8",
      url: "",
      username: "",
    });
  });
});

test("a passcode whose KeePass source names no UUID takes its own ID", () => {
  for (const sourceId of [
    "keepass:",
    "keepass:bad",
    "keepass:AAAA",
    "keepass:AAAAAAAAAAAAAAAAAAAAAA==",
    "keepass:q2s4zG3gS0mvn9Zf8nA4bB==",
  ]) {
    const entry = entryOf(entryFromPasscode(passcode({ sourceId })));
    expect(entry.id).toBe(keepassUuid(DOCUMENT_ID));
  }
});

test("keepassUuid takes only a UUID", () => {
  expect(keepassUuid("00010203-0405-0607-0809-0A0B0C0D0E0F")).toBe(
    "AAECAwQFBgcICQoLDA0ODw==",
  );
  for (const id of [null, "", "folder-1", "00010203-0405-0607-0809"]) {
    expect(keepassUuid(id)).toBeUndefined();
  }
});
