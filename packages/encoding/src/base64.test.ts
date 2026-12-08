import { expect, test } from "bun:test";
import { base64ToBytes, bytesToBase64 } from "./base64";

function withoutNativeBase64<T>(fn: () => T): T {
  const toDesc = Object.getOwnPropertyDescriptor(
    Uint8Array.prototype,
    "toBase64",
  );
  const fromDesc = Object.getOwnPropertyDescriptor(Uint8Array, "fromBase64");
  if (toDesc) {
    Object.defineProperty(Uint8Array.prototype, "toBase64", {
      value: undefined,
      configurable: true,
      writable: true,
    });
  }
  if (fromDesc) {
    Object.defineProperty(Uint8Array, "fromBase64", {
      value: undefined,
      configurable: true,
      writable: true,
    });
  }
  try {
    return fn();
  } finally {
    if (toDesc) {
      Object.defineProperty(Uint8Array.prototype, "toBase64", toDesc);
    }
    if (fromDesc) {
      Object.defineProperty(Uint8Array, "fromBase64", fromDesc);
    }
  }
}

test("base64 helpers round-trip byte arrays", () => {
  const bytes = new Uint8Array([0, 1, 2, 15, 16, 31, 127, 128, 254, 255]);
  const encoded = bytesToBase64(bytes);

  expect(encoded).toBe("AAECDxAff4D+/w==");
  expect(base64ToBytes(encoded)).toEqual(bytes);
});

test("base64 helpers round-trip lengths 0 through 65 and non-zero byteOffset subarrays", () => {
  for (let length = 0; length <= 65; length += 1) {
    const backing = new Uint8Array(length + 7);
    for (let index = 0; index < backing.length; index += 1) {
      backing[index] = (index * 37 + 13) & 0xff;
    }
    const slice = backing.subarray(3, 3 + length);
    const nativeEncoded = bytesToBase64(slice);
    const fallbackEncoded = withoutNativeBase64(() => bytesToBase64(slice));

    expect(nativeEncoded).toBe(fallbackEncoded);
    expect(base64ToBytes(nativeEncoded)).toEqual(slice);
    expect(withoutNativeBase64(() => base64ToBytes(nativeEncoded))).toEqual(
      slice,
    );
  }
});

test("base64 helpers handle multi-chunk buffers identically across native and fallback paths", () => {
  const large = new Uint8Array(65_539);
  for (let index = 0; index < large.length; index += 1) {
    large[index] = (index * 19 + 5) & 0xff;
  }

  const nativeEncoded = bytesToBase64(large);
  const fallbackEncoded = withoutNativeBase64(() => bytesToBase64(large));

  expect(nativeEncoded).toBe(fallbackEncoded);
  expect(base64ToBytes(nativeEncoded)).toEqual(large);
  expect(withoutNativeBase64(() => base64ToBytes(nativeEncoded))).toEqual(
    large,
  );
});

test("base64 decoding matches fallback across whitespace, unpadded, and invalid inputs", () => {
  for (const valid of ["", "AA==", "AA", " AA== \n\t\r\f", "AB==", "AAEC"]) {
    expect(base64ToBytes(valid)).toEqual(
      withoutNativeBase64(() => base64ToBytes(valid)),
    );
  }

  for (const invalid of ["A", "AA=", "AA===", "AA=!", "AA==\u000b", "___-"]) {
    expect(() => base64ToBytes(invalid)).toThrow();
    expect(() => withoutNativeBase64(() => base64ToBytes(invalid))).toThrow();
  }
});
