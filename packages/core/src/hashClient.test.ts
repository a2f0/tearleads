import { beforeAll, describe, expect, test } from "bun:test";
import { createHash, createHmac, hkdfSync } from "node:crypto";
import { loadLocalWasmTransport } from "./bunLoader";
import {
  createHashServiceClient,
  ErrorCode,
  type HashServiceClient,
  TearleadsCoreError,
} from "./index";

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const utf8 = (text: string) => new TextEncoder().encode(text);

function patternBytes(length: number): Uint8Array {
  return new Uint8Array(length).map((_, index) => (index * 31 + 7) & 0xff);
}

function invalidArgument(run: () => unknown, message: string): void {
  let caught: unknown;
  try {
    run();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(TearleadsCoreError);
  if (!(caught instanceof TearleadsCoreError)) return;
  expect(caught.code).toBe(ErrorCode.INVALID_ARGUMENT);
  expect(caught.message).toContain(message);
}

describe("Generated HashServiceClient over Rust WASM", () => {
  let hash: HashServiceClient;

  beforeAll(async () => {
    hash = createHashServiceClient(await loadLocalWasmTransport());
  });

  test("SHA-256 matches the FIPS 180-4 vectors and node:crypto", () => {
    expect(hex(hash.sha256({ data: new Uint8Array() }).digest)).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(hex(hash.sha256({ data: utf8("abc") }).digest)).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    // No request is the empty message.
    expect(hex(hash.sha256().digest)).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    const large = patternBytes(300_000);
    expect(hex(hash.sha256({ data: large }).digest)).toBe(
      createHash("sha256").update(large).digest("hex"),
    );
  });

  test("streamed SHA-256 carries its state through the caller", () => {
    const data = patternBytes(10_000);
    const expected = createHash("sha256").update(data).digest("hex");
    for (const chunk of [1, 63, 64, 65, 4096]) {
      let state: Uint8Array = new Uint8Array();
      let offset = 0;
      for (; offset + chunk < data.byteLength; offset += chunk) {
        state = hash.sha256StreamUpdate({
          state,
          data: data.subarray(offset, offset + chunk),
        }).state;
        expect(state.byteLength).toBe(104);
      }
      const { digest } = hash.sha256StreamFinalize({
        state,
        data: data.subarray(offset),
      });
      expect(hex(digest)).toBe(expected);
    }
  });

  test("two streams interleave without sharing state in the core", () => {
    const left = hash.sha256StreamUpdate({ data: utf8("left ") }).state;
    const right = hash.sha256StreamUpdate({ data: utf8("right ") }).state;
    const leftDigest = hash.sha256StreamFinalize({
      state: left,
      data: utf8("stream"),
    }).digest;
    const rightDigest = hash.sha256StreamFinalize({
      state: right,
      data: utf8("stream"),
    }).digest;
    expect(hex(leftDigest)).toBe(
      createHash("sha256").update("left stream").digest("hex"),
    );
    expect(hex(rightDigest)).toBe(
      createHash("sha256").update("right stream").digest("hex"),
    );
    // A state is a value: finalizing it twice gives the same digest.
    expect(
      hex(
        hash.sha256StreamFinalize({ state: left, data: utf8("stream") }).digest,
      ),
    ).toBe(hex(leftDigest));
  });

  test("a malformed stream state is refused as an invalid argument", () => {
    invalidArgument(
      () => hash.sha256StreamUpdate({ state: new Uint8Array(7) }),
      "must be empty or 104 bytes",
    );
    invalidArgument(
      () => hash.sha256StreamFinalize({ state: new Uint8Array(104).fill(255) }),
      "SHA-256 stream",
    );
  });

  test("HMAC-SHA256 matches RFC 4231 test case 2 and node:crypto", () => {
    expect(
      hex(
        hash.hmacSha256({
          key: utf8("Jefe"),
          data: utf8("what do ya want for nothing?"),
        }).tag,
      ),
    ).toBe("5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843");
    for (const keyLength of [0, 1, 32, 64, 65, 200]) {
      const key = patternBytes(keyLength);
      const data = patternBytes(777);
      expect(hex(hash.hmacSha256({ key, data }).tag)).toBe(
        createHmac("sha256", key).update(data).digest("hex"),
      );
    }
  });

  test("HKDF-SHA256 matches RFC 5869 test case 1 and node:crypto", () => {
    expect(
      hex(
        hash.hkdfSha256({
          ikm: new Uint8Array(22).fill(0x0b),
          salt: Uint8Array.from({ length: 13 }, (_, index) => index),
          info: Uint8Array.from({ length: 10 }, (_, index) => 0xf0 + index),
          length: 42,
        }).okm,
      ),
    ).toBe(
      "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865",
    );
    const ikm = patternBytes(32);
    // Some node:crypto builds refuse a zero-length output, so it has no oracle.
    expect(hash.hkdfSha256({ ikm, length: 0 }).okm).toHaveLength(0);
    for (const length of [1, 32, 33, 64, 8160]) {
      for (const salt of [new Uint8Array(), utf8("salt")]) {
        const info = utf8("tearleads.test.info");
        expect(hex(hash.hkdfSha256({ ikm, salt, info, length }).okm)).toBe(
          hex(new Uint8Array(hkdfSync("sha256", ikm, salt, info, length))),
        );
      }
    }
  });

  test("HKDF-SHA256 refuses more than 255 blocks of output", () => {
    invalidArgument(
      () => hash.hkdfSha256({ ikm: new Uint8Array(32), length: 8161 }),
      "at most 8160 bytes",
    );
  });

  test("a derived key does not share a buffer with the response wire bytes", () => {
    const { okm } = hash.hkdfSha256({ ikm: patternBytes(32), length: 32 });
    expect(okm.byteOffset).toBe(0);
    expect(okm.buffer.byteLength).toBe(32);
  });
});
