import { expect, test } from "bun:test";
import { assertDistinctBridgeKeys, createKeyReuseCheck } from "./distinctKeys";
import { expectThrowsVerification } from "./verificationError.testFixtures";

const key = (byte: number, length = 32) => new Uint8Array(length).fill(byte);

test("a keyring entry may repeat neither a key nor a name", () => {
  const isReused = createKeyReuseCheck(key(1), "sealing");

  expect(isReused(key(2), "first")).toBe(false);
  expect(isReused(key(3), "second")).toBe(false);
  // The key the keyring is sealed under counts, by its material and its name.
  expect(isReused(key(1), "third")).toBe(true);
  expect(isReused(key(4), "sealing")).toBe(true);
  expect(isReused(key(2), "fourth")).toBe(true);
  expect(isReused(key(5), "first")).toBe(true);
  expect(isReused(key(6), "fifth")).toBe(false);
});

test("a predecessor bridge joins two different 32-byte keys", () => {
  assertDistinctBridgeKeys("a bridge", key(1), key(2));
  for (const [predecessor, successor] of [
    [key(1, 31), key(2)],
    [key(1), key(2, 33)],
  ] as const) {
    expectThrowsVerification(
      () => assertDistinctBridgeKeys("a bridge", predecessor, successor),
      "invalid_shape",
      "a bridge keys must be 32 bytes",
    );
  }
  expectThrowsVerification(
    () => assertDistinctBridgeKeys("a bridge", key(1), key(1)),
    "key_epoch_reuse",
    "a bridge must use distinct key material",
  );
});
