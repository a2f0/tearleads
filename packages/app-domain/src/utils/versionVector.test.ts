import { describe, expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  emptyVersionVector,
  encodeVersionVectorCounters,
  versionVectorsEqual as loroVersionVectorsEqual,
} from "@tearleads/loro";
import { versionVectorsEqual } from "./versionVector";

describe("versionVectorsEqual", () => {
  test("matches @tearleads/loro across empty, single-peer, multi-peer, and max-u64 vectors", () => {
    const empty = emptyVersionVector();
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
      readonly [string | null | undefined, string | null | undefined]
    > = [
      [null, ""],
      [undefined, empty],
      ["", empty],
      [empty, empty],
      [single, empty],
      [zeroCounter, empty],
      [multiA, multiB],
      [multiA, single],
      [maxPeer, maxPeer],
      [maxPeer, single],
      [largeCounter, largeCounter],
      [largeCounter, single],
    ];

    for (const [left, right] of cases) {
      expect(versionVectorsEqual(left, right)).toBe(
        loroVersionVectorsEqual(left, right),
      );
    }
  });

  test("handles non-minimal zero count, duplicate peers, negative zigzag counters, and trailing bytes like Loro", () => {
    const nonMinimalEmpty = bytesToBase64(new Uint8Array([0x80, 0x00]));
    const trailingEmpty = bytesToBase64(new Uint8Array([0x00, 0x01]));
    const duplicatePeer = bytesToBase64(new Uint8Array([2, 1, 2, 1, 4]));
    const counterTwo = encodeVersionVectorCounters({ "1": 2 });
    const negativeCounter = bytesToBase64(new Uint8Array([1, 1, 1]));

    expect(versionVectorsEqual(nonMinimalEmpty, "")).toBe(
      loroVersionVectorsEqual(nonMinimalEmpty, ""),
    );
    expect(versionVectorsEqual(trailingEmpty, "")).toBe(
      loroVersionVectorsEqual(trailingEmpty, ""),
    );
    expect(versionVectorsEqual(duplicatePeer, counterTwo)).toBe(
      loroVersionVectorsEqual(duplicatePeer, counterTwo),
    );
    expect(versionVectorsEqual(negativeCounter, "")).toBe(
      loroVersionVectorsEqual(negativeCounter, ""),
    );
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
