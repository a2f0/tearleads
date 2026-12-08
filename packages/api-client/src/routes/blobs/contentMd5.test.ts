import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { bytesToHex } from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import { contentMd5Base64 } from "./contentMd5";

const ENCODER = new TextEncoder();

// Official RFC 1321 Section A.5 test suite.
const RFC_1321_VECTORS: readonly (readonly [input: string, hex: string])[] = [
  ["", "d41d8cd98f00b204e9800998ecf8427e"],
  ["a", "0cc175b9c0f1b6a831c399e269772661"],
  ["abc", "900150983cd24fb0d6963f7d28e17f72"],
  ["message digest", "f96b697d7cb7938d525a2f31aaf161d0"],
  ["abcdefghijklmnopqrstuvwxyz", "c3fcd3d76192e4007dfb496cca67e13b"],
  [
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
    "d174ab98d277d9f5a5611c2c9f419d9f",
  ],
  [
    "12345678901234567890123456789012345678901234567890123456789012345678901234567890",
    "57edf4a22be3c955ac49da2e2107b67a",
  ],
];

test("md5 matches every RFC 1321 section A.5 test vector", () => {
  for (const [input, expectedHex] of RFC_1321_VECTORS) {
    const bytes = ENCODER.encode(input);
    const encoded = contentMd5Base64(bytes);
    expect(bytesToHex(base64ToBytes(encoded))).toBe(expectedHex);
    expect(encoded).toBe(createHash("md5").update(bytes).digest("base64"));
  }
});

test("md5 matches node:crypto across padding boundaries and non-zero byteOffset slices", () => {
  for (const length of [0, 1, 54, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128]) {
    const backing = new Uint8Array(length + 11);
    for (let index = 0; index < backing.length; index += 1) {
      backing[index] = (index * 73 + 19) & 0xff;
    }
    const slice = backing.subarray(5, 5 + length);
    expect(contentMd5Base64(slice)).toBe(
      createHash("md5").update(slice).digest("base64"),
    );
  }
});

test("md5 matches node:crypto on a 5 MiB multipart blob part", () => {
  const part = new Uint8Array(5 * 1024 * 1024);
  for (let index = 0; index < part.length; index += 1) {
    part[index] = (index * 31 + 7) & 0xff;
  }
  expect(contentMd5Base64(part)).toBe(
    createHash("md5").update(part).digest("base64"),
  );
});
