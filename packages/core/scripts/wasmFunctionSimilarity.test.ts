import { describe, expect, it } from "bun:test";
import { gzipSync } from "node:zlib";
import { orderBySimilarity } from "./wasmFunctionSimilarity";

/** Pseudo-random bytes: no two seeds share a run of them. */
function randomBytes(seed: number, length: number): Uint8Array {
  let state = seed;
  return Uint8Array.from({ length }, () => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return state >>> 24;
  });
}

function join(...parts: readonly Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(parts));
}

/** A body that differs from `original` only in its first 16 bytes. */
function nearCopy(original: Uint8Array, seed: number): Uint8Array {
  return join(randomBytes(seed, 16), original.subarray(16));
}

function gzipBytes(bodies: readonly Uint8Array[]): number {
  return gzipSync(Buffer.concat(bodies)).byteLength;
}

describe("orderBySimilarity", () => {
  it("puts near-copies that gzip could not see next to each other", () => {
    const first = randomBytes(1, 20_000);
    const second = randomBytes(2, 20_000);
    const bodies = [first, second, nearCopy(first, 3), nearCopy(second, 4)];
    const order = orderBySimilarity(bodies);
    expect(order.indexOf(2)).toBe(order.indexOf(0) + 1);
    expect(Math.abs(order.indexOf(3) - order.indexOf(1))).toBe(1);
    expect(gzipBytes(order.map((fn) => bodies[fn] ?? first))).toBeLessThan(
      gzipBytes(bodies) * 0.55,
    );
  });

  it("finds shared bytes at different offsets", () => {
    const shared = randomBytes(5, 400);
    const bodies = [
      join(randomBytes(6, 31), shared),
      randomBytes(7, 431),
      join(randomBytes(8, 12), shared, randomBytes(9, 19)),
    ];
    expect(orderBySimilarity(bodies)).toEqual([0, 2, 1]);
  });

  it("ranks candidates by the share of the body that repeats", () => {
    const shared = randomBytes(10, 600);
    const bodies = [
      shared,
      join(shared, randomBytes(11, 6_000)),
      join(shared.subarray(0, 500), randomBytes(12, 100)),
    ];
    expect(orderBySimilarity(bodies)).toEqual([0, 2, 1]);
  });

  it("forgets functions that gzip can no longer reach", () => {
    const start = randomBytes(13, 4_000);
    const large = join(start.subarray(150), randomBytes(14, 40_000));
    const likeStart = join(start.subarray(0, 150), randomBytes(15, 2_000));
    const likeLarge = join(large.subarray(-100), randomBytes(16, 2_000));
    expect(orderBySimilarity([start, large, likeStart, likeLarge])).toEqual([
      0, 1, 3, 2,
    ]);
  });

  it("weighs a sequence down when many functions repeat it", () => {
    const common = randomBytes(17, 30);
    const rare = randomBytes(18, 20);
    const bodies = [
      join(common, rare),
      ...Array.from({ length: 200 }, (_, i) =>
        join(common, randomBytes(100 + i, 20)),
      ),
      join(rare, randomBytes(19, 30)),
    ];
    expect(orderBySimilarity(bodies)[1]).toBe(201);
  });

  it("keeps the original order when nothing repeats", () => {
    const bodies = [20, 21, 22, 23].map((seed) => randomBytes(seed, 300));
    expect(orderBySimilarity(bodies)).toEqual([0, 1, 2, 3]);
  });

  it("keeps the first bodies in place and compares the next with them", () => {
    const first = randomBytes(24, 300);
    const second = randomBytes(25, 300);
    const other = randomBytes(26, 300);
    const bodies = [first, second, nearCopy(first, 27), other, first];
    expect(orderBySimilarity(bodies)).toEqual([0, 4, 2, 1, 3]);
    expect(orderBySimilarity(bodies, 2)).toEqual([0, 1, 4, 2, 3]);
    expect(orderBySimilarity(bodies, 9)).toEqual([0, 1, 2, 3, 4]);
  });

  it("places bodies that are too short to compare", () => {
    expect(orderBySimilarity([])).toEqual([]);
    expect(
      orderBySimilarity([
        new Uint8Array([0x0b]),
        new Uint8Array(),
        new Uint8Array([0x00, 0x0b]),
      ]),
    ).toEqual([0, 1, 2]);
  });
});
