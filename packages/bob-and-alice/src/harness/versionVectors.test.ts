import { describe, expect, test } from "bun:test";
import {
  encodeVersionVectorCounters,
  listVersionVectorSpans,
  mergeVersionVectors,
} from "./versionVectors";

describe("versionVectors postcard LEB128 codec", () => {
  test("matches Loro wire encoding for empty, small, and max-u64 peer ids", () => {
    expect(encodeVersionVectorCounters({})).toBe("AA==");
    expect(encodeVersionVectorCounters({ "4242": 7 })).toBe("AZIhDg==");
    expect(encodeVersionVectorCounters({ "9007199254740991": 128 })).toBe(
      "Af////////8PgAI=",
    );
    expect(encodeVersionVectorCounters({ "18446744073709551615": 1 })).toBe(
      "Af///////////wEC",
    );
  });

  test("merges vectors and extracts sorted positive spans", () => {
    const start = encodeVersionVectorCounters({ "4242": 2 });
    const merged = mergeVersionVectors([
      encodeVersionVectorCounters({ "4242": 7 }),
      encodeVersionVectorCounters({ "1": 1, "4242": 3 }),
    ]);
    expect(
      listVersionVectorSpans({
        partialEndVersionVector: merged,
        partialStartVersionVector: start,
      }),
    ).toEqual([
      { endCounter: 1, peerId: "1", startCounter: 0 },
      { endCounter: 7, peerId: "4242", startCounter: 2 },
    ]);
  });
});
