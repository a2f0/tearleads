import { describe, expect, test } from "bun:test";
import { bytesToHex, hmacSha256, sha256Hex } from "@tearleads/crypto";
import { seedDigest } from "../../document-types/continuity/continuityAssets";
import { deriveSeedUuid } from "./seedAccount";

function rustDerivedSeedUuid(
  signingPrivateKey: Uint8Array,
  namespace: string,
  key: string,
): string {
  const bytes = hmacSha256(signingPrivateKey, `${namespace}/${key}`).subarray(
    0,
    16,
  );
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytesToHex(bytes);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

describe("WebCrypto seed hashing parity with Rust core", () => {
  test("deriveSeedUuid matches Rust hmacSha256 on full keys, subarrays, and empty keys", async () => {
    const backed = new Uint8Array(96);
    for (let i = 0; i < backed.length; i += 1) backed[i] = (i * 37) & 0xff;
    const cases: ReadonlyArray<Uint8Array> = [
      backed,
      backed.subarray(13, 45),
      new Uint8Array(0),
    ];
    for (const key of cases) {
      expect(
        await deriveSeedUuid(
          key,
          "sync-refusals",
          "root-1/folder/sync-refusals",
        ),
      ).toBe(
        rustDerivedSeedUuid(
          key,
          "sync-refusals",
          "root-1/folder/sync-refusals",
        ),
      );
    }
  });

  test("seedDigest matches Rust sha256Hex on text, subarrays, and >256 KiB payloads", async () => {
    const backed = new Uint8Array(300 * 1024);
    for (let i = 0; i < backed.length; i += 1) backed[i] = (i * 19) & 0xff;
    expect(await seedDigest("tearleads-seed-manifest")).toBe(
      sha256Hex("tearleads-seed-manifest"),
    );
    expect(await seedDigest(backed.subarray(17, 4096))).toBe(
      sha256Hex(backed.subarray(17, 4096)),
    );
    expect(await seedDigest(backed)).toBe(sha256Hex(backed));
  });
});
