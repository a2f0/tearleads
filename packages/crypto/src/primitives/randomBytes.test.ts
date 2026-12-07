import { describe, expect, test } from "bun:test";
import { randomBytes } from "./randomBytes";

describe("randomBytes", () => {
  test("returns an empty buffer for length 0", () => {
    const out = randomBytes(0);
    expect(out).toBeInstanceOf(Uint8Array);
    expect(out.byteLength).toBe(0);
  });

  test("returns requested lengths up to and across the 65,536-byte WebCrypto chunk limit", () => {
    for (const length of [32, 65_536, 65_537, 150_000]) {
      const out = randomBytes(length);
      expect(out.byteLength).toBe(length);
      // Verify the tail beyond 65,536 bytes is actually populated, not left zeroed.
      const tail = out.subarray(Math.max(0, length - 32));
      expect(tail.some((byte) => byte !== 0)).toBe(true);
    }
  });
});
