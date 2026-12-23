/**
 * Orders function bodies so that gzip finds one function's bytes in the next.
 *
 * gzip replaces a repeated byte string with a short reference, but only looks
 * back 32 KiB. A module holds many near-copies of one function (one per type
 * a generic is used with, one per message, one per repository), and each is
 * paid for in full unless another is inside that window.
 *
 * {@link orderBySimilarity} places functions one at a time. Each step takes the
 * function that shares the largest part of its body with the functions placed
 * in the last 32 KiB. What two bodies share is counted in shingles: every run
 * of {@link SHINGLE_BYTES} consecutive bytes, whatever its offset. The result
 * depends on nothing but the bodies, so a build is reproducible.
 */

/** How far back gzip looks for a repeat. */
const GZIP_WINDOW_BYTES = 32 * 1024;

/**
 * Long enough that two bodies sharing one share a real instruction sequence
 * and not an opcode pair; short enough to survive a changed local or constant.
 */
const SHINGLE_BYTES = 6;

/** Shingles are identified by a hash of this many bits. */
const SHINGLE_HASH_BITS = 22;
const SHINGLE_IDS = 2 ** SHINGLE_HASH_BITS;

/** Keeps shingle weights integers, so that scores add up exactly. */
const WEIGHT_SCALE = 1024;

/**
 * Added to a body's size before its score is divided by it. Without it a tiny
 * function, which saves almost nothing, wins over a long near-copy. Of the
 * values from 0 to 128 that were tried, 32 gave the smallest engine.
 */
const SIZE_OFFSET_BYTES = 32;

/** Every shingle of every body, and the functions each shingle occurs in. */
interface ShingleIndex {
  /** The shingles of each function, one per byte offset. */
  readonly shinglesOf: readonly Uint32Array[];
  /** Function numbers grouped by shingle, one entry per occurrence. */
  readonly functions: Uint32Array;
  /** Where each shingle's group starts in `functions`; one entry too many. */
  readonly groupStart: Uint32Array;
}

/** FNV-1a over the shingle at `offset`, folded to {@link SHINGLE_HASH_BITS}. */
function shingleAt(body: Uint8Array, offset: number): number {
  let hash = 0x811c9dc5;
  for (let i = offset; i < offset + SHINGLE_BYTES; i += 1) {
    hash = Math.imul(hash ^ (body[i] ?? 0), 0x01000193);
  }
  return ((hash >>> SHINGLE_HASH_BITS) ^ hash) & (SHINGLE_IDS - 1);
}

function shinglesOfBody(body: Uint8Array): Uint32Array {
  const count = Math.max(0, body.length - SHINGLE_BYTES + 1);
  return Uint32Array.from({ length: count }, (_, i) => shingleAt(body, i));
}

function indexShingles(bodies: readonly Uint8Array[]): ShingleIndex {
  const shinglesOf = bodies.map(shinglesOfBody);
  const groupStart = new Uint32Array(SHINGLE_IDS + 1);
  for (const shingles of shinglesOf) {
    for (const shingle of shingles) {
      groupStart[shingle + 1] = (groupStart[shingle + 1] ?? 0) + 1;
    }
  }
  for (let shingle = 0; shingle < SHINGLE_IDS; shingle += 1) {
    groupStart[shingle + 1] =
      (groupStart[shingle + 1] ?? 0) + (groupStart[shingle] ?? 0);
  }
  const next = groupStart.slice();
  const functions = new Uint32Array(groupStart[SHINGLE_IDS] ?? 0);
  shinglesOf.forEach((shingles, fn) => {
    for (const shingle of shingles) {
      const slot = next[shingle] ?? 0;
      functions[slot] = fn;
      next[shingle] = slot + 1;
    }
  });
  return { shinglesOf, functions, groupStart };
}

/**
 * Keeps, for every function, how much of its body occurs in the window. A
 * shingle counts for less the more often the module repeats it, because a
 * common one is in the window whichever function comes next.
 */
class WindowScores {
  readonly scores: Float64Array;
  private readonly occurrencesInWindow = new Uint32Array(SHINGLE_IDS);

  constructor(private readonly index: ShingleIndex) {
    this.scores = new Float64Array(index.shinglesOf.length);
  }

  enter(fn: number): void {
    for (const shingle of this.index.shinglesOf[fn] ?? []) {
      const before = this.occurrencesInWindow[shingle] ?? 0;
      this.occurrencesInWindow[shingle] = before + 1;
      if (before === 0) this.addToEveryFunctionWith(shingle, 1);
    }
  }

  leave(fn: number): void {
    for (const shingle of this.index.shinglesOf[fn] ?? []) {
      const before = this.occurrencesInWindow[shingle] ?? 0;
      this.occurrencesInWindow[shingle] = before - 1;
      if (before === 1) this.addToEveryFunctionWith(shingle, -1);
    }
  }

  private addToEveryFunctionWith(shingle: number, sign: 1 | -1): void {
    const { functions, groupStart } = this.index;
    const start = groupStart[shingle] ?? 0;
    const end = groupStart[shingle + 1] ?? 0;
    const bitLength = 32 - Math.clz32(end - start);
    const weight = sign * Math.floor(WEIGHT_SCALE / bitLength);
    for (let i = start; i < end; i += 1) {
      const fn = functions[i] ?? 0;
      this.scores[fn] = (this.scores[fn] ?? 0) + weight;
    }
  }
}

/** Which of the `remaining` functions fits best after those in the window. */
function bestCandidate(
  remaining: readonly number[],
  bodies: readonly Uint8Array[],
  scores: Float64Array,
): number {
  let best = 0;
  let bestScore = -1;
  for (let i = 0; i < remaining.length; i += 1) {
    const fn = remaining[i] ?? 0;
    const size = bodies[fn]?.length ?? 0;
    const score = (scores[fn] ?? 0) / (size + SIZE_OFFSET_BYTES);
    if (score > bestScore) {
      best = i;
      bestScore = score;
    }
  }
  return best;
}

/**
 * Returns the indices of `bodies` in the order to lay them out, starting with
 * the first body. The first `keptInPlace` bodies stay where they are, and
 * equally good candidates keep their original order.
 */
export function orderBySimilarity(
  bodies: readonly Uint8Array[],
  keptInPlace = 0,
): number[] {
  const window = new WindowScores(indexShingles(bodies));
  const remaining = bodies.map((_, fn) => fn);
  const order: number[] = [];
  let windowBytes = 0;
  let oldest = 0;

  while (remaining.length > 0) {
    const next =
      order.length < keptInPlace
        ? 0
        : bestCandidate(remaining, bodies, window.scores);
    const [placed = 0] = remaining.splice(next, 1);
    order.push(placed);
    window.enter(placed);
    windowBytes += bodies[placed]?.length ?? 0;
    while (windowBytes > GZIP_WINDOW_BYTES && oldest < order.length - 1) {
      const leaving = order[oldest] ?? 0;
      window.leave(leaving);
      windowBytes -= bodies[leaving]?.length ?? 0;
      oldest += 1;
    }
  }
  return order;
}
