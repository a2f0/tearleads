import { expect, test } from "bun:test";
import { createHash, createHmac, hkdfSync } from "node:crypto";
import { bytesToHex } from "./hex";
import { hkdfSha256, hmacSha256, sha256Hex } from "./seedDerivation";

test("sha256Hex matches node:crypto for strings and raw bytes", () => {
  const text = "tearleads continuity seed";
  const bytes = new Uint8Array([0, 1, 2, 3, 254, 255]);

  expect(sha256Hex(text)).toBe(createHash("sha256").update(text).digest("hex"));
  expect(sha256Hex(bytes)).toBe(
    createHash("sha256").update(bytes).digest("hex"),
  );
});

test("hmacSha256 matches node:crypto createHmac", () => {
  const key = new Uint8Array(32).fill(0x42);
  const message = "tearleads.continuity/root-1/folder/Family";

  expect(bytesToHex(hmacSha256(key, message))).toBe(
    createHmac("sha256", key).update(message).digest("hex"),
  );
  expect(bytesToHex(hmacSha256(key, new Uint8Array([9, 8, 7])))).toBe(
    createHmac("sha256", key)
      .update(new Uint8Array([9, 8, 7]))
      .digest("hex"),
  );
});

test("hkdfSha256 matches node:crypto hkdfSync", () => {
  const key = new Uint8Array(32).map((_, index) => (index * 7) & 0xff);
  const salt = "tearleads.continuity/member-recovery-key/v1";
  const info = "contact-rosa-reyes";

  const expected = new Uint8Array(hkdfSync("sha256", key, salt, info, 32));
  expect(bytesToHex(hkdfSha256(key, salt, info, 32))).toBe(
    bytesToHex(expected),
  );
});
