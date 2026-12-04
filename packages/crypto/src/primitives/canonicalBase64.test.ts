import { describe, expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import { decodeCanonicalBase64 } from "./canonicalBase64";

class CustomBase64Error extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "CustomBase64Error";
  }
}

function fail(message: string, cause?: unknown): never {
  throw new CustomBase64Error(message, cause);
}

describe("decodeCanonicalBase64", () => {
  test("decodes variable-length canonical base64 when expectedBytes is omitted", () => {
    const raw = Uint8Array.from([1, 2, 3, 4, 5]);
    const encoded = bytesToBase64(raw);

    expect(
      decodeCanonicalBase64({
        value: encoded,
        label: "payload",
        onError: fail,
      }),
    ).toEqual(raw);

    // Non-canonical pad bits (5 % 3 = 2 -> ends with '='; flipping LSB of char
    // before '=' decodes to identical bytes but fails canonical round-trip).
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const lastDataIdx = encoded.length - 2;
    const flippedChar =
      alphabet[alphabet.indexOf(encoded[lastDataIdx] ?? "A") ^ 1] ?? "B";
    const nonCanonical = `${encoded.slice(0, lastDataIdx)}${flippedChar}=`;
    expect(() =>
      decodeCanonicalBase64({
        value: nonCanonical,
        label: "payload",
        onError: fail,
      }),
    ).toThrow(CustomBase64Error);

    expect(() =>
      decodeCanonicalBase64({
        value: "not!valid*base64",
        label: "payload",
        onError: fail,
      }),
    ).toThrow(CustomBase64Error);
  });

  test("enforces exact byte and encoded length when expectedBytes is set", () => {
    const raw = Uint8Array.from({ length: 12 }, (_unused, index) => index + 1);
    const encoded = bytesToBase64(raw);

    expect(
      decodeCanonicalBase64({
        value: encoded,
        label: "iv",
        expectedBytes: 12,
        onError: fail,
      }),
    ).toEqual(raw);

    expect(() =>
      decodeCanonicalBase64({
        value: bytesToBase64(new Uint8Array(8)),
        label: "iv",
        expectedBytes: 12,
        onError: fail,
      }),
    ).toThrow("iv has an invalid encoded length");

    // 10 bytes has the same 16-char base64 length as 12 bytes (padded with '=='),
    // so only the decoded byte-length check rejects it.
    expect(() =>
      decodeCanonicalBase64({
        value: bytesToBase64(new Uint8Array(10)),
        label: "iv",
        expectedBytes: 12,
        onError: fail,
      }),
    ).toThrow("iv must encode exactly 12 bytes in canonical base64");
  });
});
