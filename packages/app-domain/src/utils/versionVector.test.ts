import { describe, expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  EMPTY_VERSION_VECTOR,
  versionVectorCounters,
  versionVectorsEqual,
} from "./versionVector";

function encodeVarintU64(value: bigint): number[] {
  const bytes: number[] = [];
  let remaining = value;
  while (remaining >= 0x80n) {
    bytes.push(Number((remaining & 0x7fn) | 0x80n));
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return bytes;
}

function encodeZigzagI32(value: number): number[] {
  const zigzag = ((value << 1) ^ (value >> 31)) >>> 0;
  return encodeVarintU64(BigInt(zigzag));
}

function encodeVersionVectorCounters(
  counters: Readonly<Record<string, number>>,
): string {
  const entries = Object.entries(counters);
  const bytes: number[] = encodeVarintU64(BigInt(entries.length));
  for (const [peerId, counter] of entries) {
    bytes.push(...encodeVarintU64(BigInt(peerId)));
    bytes.push(...encodeZigzagI32(counter));
  }
  return bytesToBase64(new Uint8Array(bytes));
}

test("versionVectorCounters counts the operations of every peer", () => {
  const counters = { "7": 1, "18446744073709551615": 42 };
  const version = encodeVersionVectorCounters(counters);
  expect(Object.fromEntries(versionVectorCounters(version))).toEqual(counters);
  expect(versionVectorCounters(undefined).size).toBe(0);
});

describe("versionVectorsEqual", () => {
  test("compares empty, single-peer, multi-peer, and max-u64 vectors canonically", () => {
    const empty = EMPTY_VERSION_VECTOR;
    const single = encodeVersionVectorCounters({ "1": 1 });
    const zeroCounter = encodeVersionVectorCounters({ "1": 0 });
    const multiA = encodeVersionVectorCounters({ "1": 1, "2": 3 });
    const multiB = encodeVersionVectorCounters({ "2": 3, "1": 1 });
    const maxPeer = encodeVersionVectorCounters({
      "18446744073709551615": 42,
    });
    const largeCounter = encodeVersionVectorCounters({
      "99": 2_147_483_647,
    });

    const cases: ReadonlyArray<
      readonly [string | null | undefined, string | null | undefined, boolean]
    > = [
      [null, "", true],
      [undefined, empty, true],
      ["", empty, true],
      [empty, empty, true],
      [single, empty, false],
      [zeroCounter, empty, false],
      [multiA, multiB, true],
      [multiA, single, false],
      [maxPeer, maxPeer, true],
      [maxPeer, single, false],
      [largeCounter, largeCounter, true],
      [largeCounter, single, false],
    ];

    for (const [left, right, expected] of cases) {
      expect(versionVectorsEqual(left, right)).toBe(expected);
    }
  });

  test("handles non-minimal zero count, duplicate peers, negative zigzag counters, and trailing bytes", () => {
    const nonMinimalEmpty = bytesToBase64(new Uint8Array([0x80, 0x00]));
    const trailingEmpty = bytesToBase64(new Uint8Array([0x00, 0x01]));
    const duplicatePeer = bytesToBase64(new Uint8Array([2, 1, 2, 1, 4]));
    const counterTwo = encodeVersionVectorCounters({ "1": 2 });
    const negativeCounter = bytesToBase64(new Uint8Array([1, 1, 1]));

    expect(versionVectorsEqual(nonMinimalEmpty, "")).toBe(true);
    expect(versionVectorsEqual(trailingEmpty, "")).toBe(true);
    expect(versionVectorsEqual(duplicatePeer, counterTwo)).toBe(true);
    expect(versionVectorsEqual(negativeCounter, "")).toBe(false);
  });

  test("rejects malformed or truncated encoded buffers", () => {
    const truncatedCount = bytesToBase64(new Uint8Array([0x80]));
    const truncatedBody = bytesToBase64(new Uint8Array([2, 1, 2]));
    const overflowPeer = bytesToBase64(
      new Uint8Array([
        1, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 2, 2,
      ]),
    );

    expect(() => versionVectorsEqual(truncatedCount, "")).toThrow();
    expect(() => versionVectorsEqual(truncatedBody, "")).toThrow();
    expect(() => versionVectorsEqual(overflowPeer, "")).toThrow();
  });
});
