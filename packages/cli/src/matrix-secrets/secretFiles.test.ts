import { expect, test } from "bun:test";
import type { MatrixSecretsFile } from "@tearleads/matrix-secrets";
import { BASE64_CONTENTS_ATTRIBUTE, secretDocument } from "./secretDocuments";
import { type SecretDocument, secretFile } from "./secretFiles";

const modifiedAt = "2026-10-22T15:07:10.000Z";
const KEYSTORE = new Uint8Array([0xfe, 0xed, 0x00, 0xff]);
const PRIVATE_KEY =
  "-----BEGIN PRIVATE KEY-----\nMIGT\n-----END PRIVATE KEY-----\n";

/** A file as a restore stores it, then as the export reads it back. */
function restored(file: MatrixSecretsFile) {
  const { fields, kind, rows } = secretDocument("folder", file);
  return secretFile({ fields, kind, rows });
}

const envDocument = (
  rows: SecretDocument["rows"],
  fileName = "app.env",
): SecretDocument => ({ fields: { fileName }, kind: "env_file", rows });

test("a restored file comes back as the same file", () => {
  const base = { modifiedAt, name: "AuthKey.p8", path: "root/AuthKey.p8" };
  expect(restored({ ...base, kind: "text", text: PRIVATE_KEY })).toEqual({
    file: { contents: PRIVATE_KEY, name: "AuthKey.p8" },
    status: "passcode",
  });
  expect(
    restored({ ...base, bytes: KEYSTORE, kind: "binary", name: "k.keystore" }),
  ).toEqual({
    file: { contents: KEYSTORE, name: "k.keystore" },
    status: "passcode",
  });
  // Comments and lines that are not NAME=value were never restored.
  const text = '# c\nexport A=1\nB="two words"\nEMPTY=\nnot one\n';
  expect(restored({ ...base, kind: "env", name: "app.env", text })).toEqual({
    file: { contents: "A=1\nB='two words'\nEMPTY=\n", name: "app.env" },
    status: "env-file",
  });
});

test("blank rows are skipped, and a .env document with no rows is an empty file", () => {
  expect(
    secretFile(
      envDocument([
        { key: "", value: "" },
        { key: "A", value: "1" },
      ]),
    ),
  ).toEqual({
    file: { contents: "A=1\n", name: "app.env" },
    status: "env-file",
  });
  expect(secretFile(envDocument([]))).toEqual({
    file: { contents: "", name: "app.env" },
    status: "env-file",
  });
});

test("a document that cannot be written says why, naming its keys", () => {
  expect(
    secretFile(
      envDocument([
        { key: "1BAD", value: "x" },
        { key: "OK", value: "1" },
        { key: "TWO", value: "a\nb" },
      ]),
    ),
  ).toEqual({
    name: "app.env",
    problem:
      '"1BAD" is not a variable name; the value of TWO spans lines or holds a NUL',
    status: "unwritable",
  });
  expect(secretFile(envDocument([], " "))).toEqual({
    name: " ",
    problem: "the .env file has no file name",
    status: "unwritable",
  });
  const passcode = (title: string, value: string): SecretDocument => ({
    fields: { title },
    kind: "passcode",
    rows: [{ name: BASE64_CONTENTS_ATTRIBUTE, protected: "true", value }],
  });
  // Buffer would decode both, dropping what is not base64.
  for (const value of ["not base64!", "/u0A_w=="]) {
    expect(secretFile(passcode("k.keystore", value))).toEqual({
      name: "k.keystore",
      problem: "its Contents (base64) is not base64",
      status: "unwritable",
    });
  }
  // Wrapped lines, as an editor might leave them, still decode.
  expect(secretFile(passcode("k.keystore", "/u0A\n/w=="))).toEqual({
    file: { contents: KEYSTORE, name: "k.keystore" },
    status: "passcode",
  });
  expect(secretFile(passcode("", "/u0A/w=="))).toMatchObject({
    problem: "the passcode has no title to name its file",
    status: "unwritable",
  });
});

test("other documents and passcodes without Contents are not files", () => {
  for (const document of [
    { fields: { title: "GitHub" }, kind: "passcode", rows: [] },
    {
      fields: { title: "GitHub" },
      kind: "passcode",
      rows: [{ name: "Recovery codes", value: "x" }],
    },
    { fields: { title: "Contents" }, kind: "note", rows: [] },
  ]) {
    expect(secretFile(document)).toEqual({ status: "not-a-file" });
  }
});
