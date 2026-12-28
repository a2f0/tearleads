import { expect, test } from "bun:test";
import { encodeCursor } from "../../utils/cursor";
import {
  openMemberPendingDeletionCursor,
  PendingBlobDeletionsError,
  sealMemberPendingDeletionCursor,
} from "./pendingDeletionCursor";

const KEY = "tearleads-test-member-pending-deletion-cursor-key";
const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const USER_A = "33333333-3333-4333-8333-333333333333";
const USER_B = "44444444-4444-4444-8444-444444444444";
const BLOB_ID = "55555555-5555-4555-8555-555555555555";

test("seals and opens member cursors without exposing plaintext blob ids", () => {
  const first = sealMemberPendingDeletionCursor({
    afterId: BLOB_ID,
    cursorHmacKey: KEY,
    organizationId: ORG_A,
    userId: USER_A,
  });
  const second = sealMemberPendingDeletionCursor({
    afterId: BLOB_ID,
    cursorHmacKey: KEY,
    organizationId: ORG_A,
    userId: USER_A,
  });

  expect(first).toMatch(/^m1\/[A-Za-z0-9_-]{86}$/u);
  expect(first).not.toBe(second);
  expect(first).not.toContain(BLOB_ID);
  expect(
    Buffer.from(first.slice(3), "base64url").toString("utf8"),
  ).not.toContain(BLOB_ID);
  expect(
    openMemberPendingDeletionCursor({
      cursor: first,
      cursorHmacKey: KEY,
      organizationId: ORG_A,
      userId: USER_A,
    }),
  ).toBe(BLOB_ID);
});

test("rejects cross-user, cross-organization, rotated-key, forged and legacy cursors", () => {
  const sealed = sealMemberPendingDeletionCursor({
    afterId: BLOB_ID,
    cursorHmacKey: KEY,
    organizationId: ORG_A,
    userId: USER_A,
  });
  const rawBytes = Buffer.from(sealed.slice(3), "base64url");
  const tamperedTagBytes = Buffer.from(rawBytes);
  tamperedTagBytes[12] = (tamperedTagBytes[12] ?? 0) ^ 0x01;
  const tamperedTag = `m1/${tamperedTagBytes.toString("base64url")}`;
  const tamperedCipherBytes = Buffer.from(rawBytes);
  tamperedCipherBytes[rawBytes.length - 1] =
    (tamperedCipherBytes[rawBytes.length - 1] ?? 0) ^ 0x01;
  const tamperedCipher = `m1/${tamperedCipherBytes.toString("base64url")}`;
  const adminCursor = encodeCursor({
    afterId: BLOB_ID,
    scope: `organization:pending-blob-deletions:${ORG_A}`,
  });

  const cases: Array<Parameters<typeof openMemberPendingDeletionCursor>[0]> = [
    {
      cursor: sealed,
      cursorHmacKey: KEY,
      organizationId: ORG_A,
      userId: USER_B,
    },
    {
      cursor: sealed,
      cursorHmacKey: KEY,
      organizationId: ORG_B,
      userId: USER_A,
    },
    {
      cursor: sealed,
      cursorHmacKey: `${KEY}-rotated`,
      organizationId: ORG_A,
      userId: USER_A,
    },
    {
      cursor: tamperedTag,
      cursorHmacKey: KEY,
      organizationId: ORG_A,
      userId: USER_A,
    },
    {
      cursor: tamperedCipher,
      cursorHmacKey: KEY,
      organizationId: ORG_A,
      userId: USER_A,
    },
    {
      cursor: adminCursor,
      cursorHmacKey: KEY,
      organizationId: ORG_A,
      userId: USER_A,
    },
    {
      cursor: `m2/${sealed.slice(3)}`,
      cursorHmacKey: KEY,
      organizationId: ORG_A,
      userId: USER_A,
    },
    {
      cursor: "not-a-valid-cursor",
      cursorHmacKey: KEY,
      organizationId: ORG_A,
      userId: USER_A,
    },
  ];

  for (const input of cases) {
    expect(() => openMemberPendingDeletionCursor(input)).toThrow(
      PendingBlobDeletionsError,
    );
  }
});
