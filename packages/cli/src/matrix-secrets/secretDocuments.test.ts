import { expect, test } from "bun:test";
import {
  BASE64_CONTENTS_ATTRIBUTE,
  CONTENTS_ATTRIBUTE,
  envLinesLeftOut,
  secretDocument,
} from "./secretDocuments";

const modifiedAt = "2026-10-22T15:07:10.000Z";

test("a .env file becomes a .env document with one row per variable", () => {
  const text =
    '# Stripe\nexport A=1\nB="two words"\nEMPTY=\n\nnot an assignment\n';
  expect(
    secretDocument("folder-1", {
      kind: "env",
      modifiedAt,
      name: "app.env",
      path: "tearleads/prod/app.env",
      text,
    }),
  ).toEqual({
    fields: { fileName: "app.env" },
    folderId: "folder-1",
    kind: "env_file",
    rows: [
      { key: "A", value: "1" },
      { key: "B", value: "two words" },
      { key: "EMPTY", value: "" },
    ],
    sourceId: "tearleads/prod/app.env",
  });
  expect(envLinesLeftOut(text)).toEqual({ comments: 1, other: 1 });
  expect(envLinesLeftOut("A=1\r\n# x\r\n")).toEqual({ comments: 1, other: 0 });
});

test("any other file becomes a passcode holding it as a protected attribute", () => {
  const key = "-----BEGIN PRIVATE KEY-----\nMIGT\n-----END PRIVATE KEY-----\n";
  expect(
    secretDocument("folder-2", {
      kind: "text",
      modifiedAt,
      name: "AuthKey.p8",
      path: "root/AuthKey.p8",
      text: key,
    }),
  ).toEqual({
    fields: {
      sourceId: "matrix-secrets:root/AuthKey.p8",
      sourceModifiedAt: modifiedAt,
      title: "AuthKey.p8",
    },
    folderId: "folder-2",
    kind: "passcode",
    rows: [{ name: CONTENTS_ATTRIBUTE, protected: "true", value: key }],
    sourceId: "root/AuthKey.p8",
  });

  const keystore = secretDocument("folder-2", {
    bytes: new Uint8Array([0xfe, 0xed, 0x00, 0xff]),
    kind: "binary",
    modifiedAt,
    name: "upload.keystore",
    path: "tearleads/prod/upload.keystore",
  });
  expect(keystore.kind).toBe("passcode");
  expect(keystore.rows).toEqual([
    { name: BASE64_CONTENTS_ATTRIBUTE, protected: "true", value: "/u0A/w==" },
  ]);
});
