import { expect, test } from "bun:test";
import {
  TransparencyHashScheme,
  TransparencyRefusalCode,
} from "@tearleads/core";
import { KeyingVerificationError } from "../core/verificationError";
import {
  packDigest,
  packDigests,
  requireAccepted,
  throwRefusal,
  unpackDigest,
  unpackDigests,
  unpackSafeNonNegativeInteger,
  wireFixedBytes,
  wireHashScheme,
  wireIndex,
  wireLogId,
  wireSafeNonNegativeInteger,
  wireSize,
} from "./transparencyWire";

/**
 * The conversions on each side of the core's `TransparencyService`, apart
 * from the core: what is refused before it would cross, and that a response
 * the core could not have meant is never read as acceptance.
 */

const HASH = "0123456789abcdef".repeat(4);

function caught(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}

function refusal(run: () => unknown): readonly [string, string] {
  const error = caught(run);
  if (!(error instanceof KeyingVerificationError)) {
    throw error;
  }
  return [error.code, error.message];
}

test("only an acceptance returns from a verification response", () => {
  expect(requireAccepted({ case: "accepted" })).toBeUndefined();

  const refused = caught(() =>
    requireAccepted({
      case: "refusal",
      value: { code: TransparencyRefusalCode.ROLLBACK, message: "older" },
    }),
  );
  expect(refused).toBeInstanceOf(KeyingVerificationError);
  expect(refused).toMatchObject({ code: "rollback", message: "older" });

  // A response with no outcome is a failure, not an acceptance, and not a
  // verification refusal either: nothing was verified.
  const empty = caught(() => requireAccepted({ case: undefined }));
  expect(empty).toBeInstanceOf(Error);
  expect(empty).not.toBeInstanceOf(KeyingVerificationError);
  expect(empty).toMatchObject({
    message: "transparency core returned no outcome",
  });
  expect(caught(() => throwRefusal(undefined))).toMatchObject({
    message: "transparency core returned no outcome",
  });
});

test("each refusal code is its keying verification code and no other is trusted", () => {
  const codes = [
    [TransparencyRefusalCode.EQUIVOCATION, "equivocation"],
    [TransparencyRefusalCode.HASH_MISMATCH, "hash_mismatch"],
    [TransparencyRefusalCode.INVALID_SHAPE, "invalid_shape"],
    [TransparencyRefusalCode.MISSING_DEPENDENCY, "missing_dependency"],
    [TransparencyRefusalCode.OBJECT_MISMATCH, "object_mismatch"],
    [TransparencyRefusalCode.ROLLBACK, "rollback"],
  ] as const;
  for (const [code, expected] of codes) {
    expect(refusal(() => throwRefusal({ code, message: "why" }))).toEqual([
      expected,
      "why",
    ]);
  }
  // Every named wire value but the zero value is mapped above.
  const named = Object.values(TransparencyRefusalCode).filter(
    (value) => typeof value === "number",
  );
  expect(named.length).toBe(codes.length + 1);

  for (const code of [TransparencyRefusalCode.UNSPECIFIED, 7, 99, -1]) {
    const unknown = caught(() => throwRefusal({ code, message: "why" }));
    expect(unknown).not.toBeInstanceOf(KeyingVerificationError);
    expect(unknown).toMatchObject({
      message: "transparency core refused without a known code",
    });
  }
});

test("a digest from the core is 32 bytes or it is a failure", () => {
  const digest = Uint8Array.from({ length: 32 }, (_, index) => index);
  const hex =
    "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
  expect(unpackDigest(digest)).toBe(hex);
  expect(unpackDigests(new Uint8Array())).toEqual([]);
  expect(unpackDigests(new Uint8Array([...digest, ...digest]))).toEqual([
    hex,
    hex,
  ]);
  for (const length of [0, 31, 33, 64]) {
    expect(() => unpackDigest(new Uint8Array(length))).toThrow(
      "transparency core returned a malformed digest",
    );
  }
  for (const length of [1, 31, 33, 63]) {
    expect(() => unpackDigests(new Uint8Array(length))).toThrow(
      "transparency core returned a malformed digest list",
    );
  }
});

test("a hash crosses as its 32 bytes and anything else is refused", () => {
  expect(unpackDigest(packDigest(HASH, "hash"))).toBe(HASH);
  expect(unpackDigests(packDigests([HASH, HASH], "hashes"))).toEqual([
    HASH,
    HASH,
  ]);
  expect(packDigests([], "hashes")).toEqual(new Uint8Array());
  for (const malformed of [
    HASH.toUpperCase(),
    HASH.slice(1),
    `${HASH}0`,
    `${HASH.slice(0, 63)}g`,
    `${HASH.slice(0, 63)}/`,
    `${HASH.slice(0, 63)}:`,
    `${HASH.slice(0, 63)}\``,
    "",
  ]) {
    expect(refusal(() => packDigest(malformed, "the hash"))).toEqual([
      "hash_mismatch",
      "the hash must be a 64-character lowercase hex hash",
    ]);
    expect(refusal(() => packDigests([HASH, malformed], "hashes"))).toEqual([
      "hash_mismatch",
      "hashes[1] must be a 64-character lowercase hex hash",
    ]);
  }
});

test("a size crosses exactly or is refused, and an index that is none is out of bounds", () => {
  expect(wireSize(0)).toBe(0n);
  expect(wireSize(-0)).toBe(0n);
  expect(wireSize(Number.MAX_SAFE_INTEGER)).toBe(9007199254740991n);
  expect(wireSize(2 ** 60)).toBe(2n ** 60n);
  expect(wireSize(2 ** 64 - 2 ** 11)).toBe(2n ** 64n - 2n ** 11n);
  const beyond = 2n ** 64n - 1n;
  for (const value of [
    -1,
    1.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    2 ** 64,
    Number.MAX_VALUE,
  ]) {
    expect(refusal(() => wireSize(value))).toEqual([
      "invalid_shape",
      "transparency tree size or leaf index exceeds 64 bits",
    ]);
    expect(wireIndex(value)).toBe(beyond);
  }
  expect(wireIndex(5)).toBe(5n);
});

test("a log id that Protobuf text cannot carry is refused", () => {
  for (const logId of ["keying-transparency-log", "log-é-\u{1f512}", ""]) {
    expect(wireLogId(logId, "checkpoint")).toBe(logId);
  }
  for (const logId of ["log-\ud800", "\udc00-log", "log-\ud800-\ud800"]) {
    expect(refusal(() => wireLogId(logId, "checkpoint"))).toEqual([
      "invalid_shape",
      "checkpoint.logId must be well-formed Unicode",
    ]);
  }
});

test("hash scheme, safe integer, and fixed-byte conversions fail closed", () => {
  expect(wireHashScheme()).toBe(TransparencyHashScheme.CANONICAL_JSON);
  expect(wireHashScheme("canonical_json")).toBe(
    TransparencyHashScheme.CANONICAL_JSON,
  );
  expect(wireHashScheme("rfc6962_binary")).toBe(
    TransparencyHashScheme.RFC6962_BINARY,
  );
  expect(refusal(() => wireHashScheme("unknown" as "canonical_json"))).toEqual([
    "invalid_shape",
    "unsupported transparency hash scheme: unknown",
  ]);

  expect(wireSafeNonNegativeInteger(0, "treeSize")).toBe(0n);
  expect(wireSafeNonNegativeInteger(Number.MAX_SAFE_INTEGER, "treeSize")).toBe(
    BigInt(Number.MAX_SAFE_INTEGER),
  );
  for (const bad of [-1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
    expect(refusal(() => wireSafeNonNegativeInteger(bad, "treeSize"))).toEqual([
      "invalid_shape",
      "treeSize must be a safe non-negative integer",
    ]);
  }

  expect(unpackSafeNonNegativeInteger(42n, "treeSize")).toBe(42);
  expect(() =>
    unpackSafeNonNegativeInteger(BigInt(Number.MAX_SAFE_INTEGER) + 1n, "ts"),
  ).toThrow("transparency core returned an out-of-range ts");

  const seed = new Uint8Array(32).fill(7);
  expect(wireFixedBytes(seed, 32, "seed")).toBe(seed);
  expect(refusal(() => wireFixedBytes(new Uint8Array(31), 32, "seed"))).toEqual(
    ["invalid_shape", "seed must be a 32-byte Uint8Array"],
  );
});
