import { createHash } from "node:crypto";

/** C2SP `tlog-tiles` height-8 tile geometry (`2^8 = 256` hashes per tile). */
export const TRANSPARENCY_TILE_HEIGHT = 8;
export const TRANSPARENCY_TILE_WIDTH = 256;
export const TRANSPARENCY_MAX_TILE_LEVEL = 7;
export const TRANSPARENCY_HEX_DIGEST_LENGTH = 64;

/** RFC 6962 empty-tree hash: `SHA-256("")`. */
export const RFC6962_EMPTY_TREE_HASH =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const LOWERCASE_HEX_DIGEST_REGEX = /^[0-9a-f]{64}$/u;
const RFC6962_NODE_PREFIX = Buffer.from([0x01]);

export interface TransparencyTileCoordinate {
  readonly tileLevel: number;
  readonly tileIndex: number;
}

export interface StoredTransparencyTile {
  readonly tileLevel: number;
  readonly tileIndex: number;
  readonly tileWidth: number;
  readonly hashesHex: string;
}

export interface TransparencyLeafRange {
  readonly lo: bigint;
  readonly hi: bigint;
}

export interface CompleteSubtreeRef {
  readonly nodeLevel: number;
  readonly nodeIndex: bigint;
}

export function tileCoordinateKey(coord: TransparencyTileCoordinate): string {
  return `${coord.tileLevel}:${coord.tileIndex}`;
}

/** RFC 6962 interior node hash: `SHA-256(0x01 || left || right)`. */
function rfc6962NodeHashBytes(left: Buffer, right: Buffer): Buffer {
  return createHash("sha256")
    .update(RFC6962_NODE_PREFIX)
    .update(left)
    .update(right)
    .digest();
}

/** Hex wrapper around `rfc6962NodeHashBytes` for 64-char lowercase hex digests. */
export function rfc6962NodeHashHex(leftHex: string, rightHex: string): string {
  if (
    !LOWERCASE_HEX_DIGEST_REGEX.test(leftHex) ||
    !LOWERCASE_HEX_DIGEST_REGEX.test(rightHex)
  ) {
    throw new RangeError("RFC 6962 node hash inputs must be 64-char lower hex");
  }
  return rfc6962NodeHashBytes(
    Buffer.from(leftHex, "hex"),
    Buffer.from(rightHex, "hex"),
  ).toString("hex");
}

function largestPowerOfTwoLessThanBigInt(value: bigint): bigint {
  if (value <= 2n) {
    return 1n;
  }
  let power = 1n;
  while (power << 1n < value) {
    power <<= 1n;
  }
  return power;
}

function highestBitIndexBigInt(value: bigint): number {
  let bits = 0;
  let remaining = value;
  while (remaining > 1n) {
    remaining >>= 1n;
    bits += 1;
  }
  return bits;
}

/**
 * Width (`0..=256`) of tile `(tileLevel, tileIndex)` that is committed within
 * `treeSize`. Returns `0` when the tile has no complete subtrees at `treeSize`.
 */
export function committedTileWidth(
  treeSize: number,
  tileLevel: number,
  tileIndex: number,
): number {
  if (
    !Number.isSafeInteger(treeSize) ||
    treeSize < 0 ||
    !Number.isInteger(tileLevel) ||
    tileLevel < 0 ||
    tileLevel > TRANSPARENCY_MAX_TILE_LEVEL ||
    !Number.isSafeInteger(tileIndex) ||
    tileIndex < 0
  ) {
    return 0;
  }
  const totalSubtrees =
    BigInt(treeSize) >> BigInt(tileLevel * TRANSPARENCY_TILE_HEIGHT);
  const start = BigInt(tileIndex) << BigInt(TRANSPARENCY_TILE_HEIGHT);
  if (start >= totalSubtrees) {
    return 0;
  }
  const remaining = totalSubtrees - start;
  return remaining >= BigInt(TRANSPARENCY_TILE_WIDTH)
    ? TRANSPARENCY_TILE_WIDTH
    : Number(remaining);
}

/**
 * Returns the exact `width * 64` lowercase hex prefix of `storedTile`, refusing
 * any stored row that does not cover `width` hashes cleanly.
 */
export function sliceTileHashesHex(
  storedTile: StoredTransparencyTile,
  width: number,
): string {
  if (
    !Number.isInteger(width) ||
    width < 1 ||
    width > TRANSPARENCY_TILE_WIDTH ||
    width > storedTile.tileWidth ||
    storedTile.hashesHex.length !==
      storedTile.tileWidth * TRANSPARENCY_HEX_DIGEST_LENGTH
  ) {
    throw new Error(
      `Stored transparency tile (${storedTile.tileLevel}, ${storedTile.tileIndex}) does not cover width ${width}`,
    );
  }
  return storedTile.hashesHex.slice(0, width * TRANSPARENCY_HEX_DIGEST_LENGTH);
}

function inclusionProofSubranges(
  leafIndex: number,
  treeSize: number,
): readonly TransparencyLeafRange[] {
  if (
    !Number.isSafeInteger(treeSize) ||
    treeSize < 1 ||
    !Number.isSafeInteger(leafIndex) ||
    leafIndex < 0 ||
    leafIndex >= treeSize
  ) {
    throw new RangeError(
      `Invalid inclusion proof bounds: leafIndex=${leafIndex}, treeSize=${treeSize}`,
    );
  }
  let lo = 0n;
  let hi = BigInt(treeSize);
  let index = BigInt(leafIndex);
  const ranges: TransparencyLeafRange[] = [];
  while (hi - lo >= 2n) {
    const split = largestPowerOfTwoLessThanBigInt(hi - lo);
    if (index < split) {
      ranges.push({ hi, lo: lo + split });
      hi = lo + split;
    } else {
      ranges.push({ hi: lo + split, lo });
      index -= split;
      lo += split;
    }
  }
  ranges.reverse();
  return ranges;
}

function consistencyProofSubranges(
  firstTreeSize: number,
  secondTreeSize: number,
): readonly TransparencyLeafRange[] {
  if (
    !Number.isSafeInteger(firstTreeSize) ||
    !Number.isSafeInteger(secondTreeSize) ||
    firstTreeSize < 0 ||
    secondTreeSize < 0 ||
    firstTreeSize > secondTreeSize
  ) {
    throw new RangeError(
      `Invalid consistency proof bounds: first=${firstTreeSize}, second=${secondTreeSize}`,
    );
  }
  if (firstTreeSize === 0 || firstTreeSize === secondTreeSize) {
    return [];
  }
  let lo = 0n;
  let hi = BigInt(secondTreeSize);
  let previous = BigInt(firstTreeSize);
  let onlyWentLeft = true;
  const ranges: TransparencyLeafRange[] = [];
  while (previous !== hi - lo) {
    const size = hi - lo;
    if (size < 2n) {
      break;
    }
    const split = largestPowerOfTwoLessThanBigInt(size);
    if (previous <= split) {
      ranges.push({ hi, lo: lo + split });
      hi = lo + split;
    } else {
      ranges.push({ hi: lo + split, lo });
      previous -= split;
      lo += split;
      onlyWentLeft = false;
    }
  }
  if (!onlyWentLeft) {
    ranges.push({ hi, lo });
  }
  ranges.reverse();
  return ranges;
}

export function decomposeAlignedRange(
  range: TransparencyLeafRange,
): readonly CompleteSubtreeRef[] {
  const refs: CompleteSubtreeRef[] = [];
  let cursor = range.lo;
  let remaining = range.hi - range.lo;
  while (remaining > 0n) {
    const nodeLevel = highestBitIndexBigInt(remaining);
    const span = 1n << BigInt(nodeLevel);
    if ((cursor & (span - 1n)) !== 0n) {
      throw new Error(
        `Unaligned Merkle subrange [${range.lo}, ${range.hi}) at span ${span}`,
      );
    }
    refs.push({
      nodeIndex: cursor >> BigInt(nodeLevel),
      nodeLevel,
    });
    cursor += span;
    remaining -= span;
  }
  return refs;
}

export function tileForCompleteSubtree(ref: CompleteSubtreeRef): {
  readonly coord: TransparencyTileCoordinate;
  readonly offset: number;
  readonly span: number;
} {
  const tileLevel = Math.floor(ref.nodeLevel / TRANSPARENCY_TILE_HEIGHT);
  const inTileLevel = ref.nodeLevel % TRANSPARENCY_TILE_HEIGHT;
  const span = 1 << inTileLevel;
  const globalEntryStart = ref.nodeIndex << BigInt(inTileLevel);
  const tileIndexBigInt = globalEntryStart >> BigInt(TRANSPARENCY_TILE_HEIGHT);
  if (
    tileLevel > TRANSPARENCY_MAX_TILE_LEVEL ||
    tileIndexBigInt > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    throw new RangeError(
      `Subtree (${ref.nodeLevel}, ${ref.nodeIndex}) exceeds height-8 tile bounds`,
    );
  }
  const offset = Number(globalEntryStart & BigInt(TRANSPARENCY_TILE_WIDTH - 1));
  return {
    coord: { tileIndex: Number(tileIndexBigInt), tileLevel },
    offset,
    span,
  };
}

function collectRequiredTiles(
  ranges: readonly TransparencyLeafRange[],
): readonly TransparencyTileCoordinate[] {
  const seen = new Map<string, TransparencyTileCoordinate>();
  for (const range of ranges) {
    for (const ref of decomposeAlignedRange(range)) {
      const { coord } = tileForCompleteSubtree(ref);
      const key = tileCoordinateKey(coord);
      if (!seen.has(key)) {
        seen.set(key, coord);
      }
    }
  }
  return [...seen.values()];
}

export function foldBinaryTreeHashes(leaves: readonly Buffer[]): Buffer {
  let level = [...leaves];
  while (level.length > 1) {
    const nextLevel: Buffer[] = [];
    for (let index = 0; index < level.length; index += 2) {
      const left = level[index];
      const right = level[index + 1];
      if (left === undefined || right === undefined) {
        throw new Error("Unexpected odd node count in complete subtree fold");
      }
      nextLevel.push(rfc6962NodeHashBytes(left, right));
    }
    level = nextLevel;
  }
  const root = level[0];
  if (root === undefined) {
    throw new Error("Empty complete subtree fold");
  }
  return root;
}

function hashCompleteSubtreeFromTiles(
  ref: CompleteSubtreeRef,
  tilesByKey: ReadonlyMap<string, StoredTransparencyTile>,
  subtreeCache: Map<string, Buffer>,
): Buffer {
  const cacheKey = `${ref.nodeLevel}:${ref.nodeIndex}`;
  const cached = subtreeCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const { coord, offset, span } = tileForCompleteSubtree(ref);
  const tile = tilesByKey.get(tileCoordinateKey(coord));
  if (tile === undefined) {
    throw new Error(
      `Missing transparency tile (${coord.tileLevel}, ${coord.tileIndex})`,
    );
  }
  const requiredEnd = offset + span;
  if (
    tile.tileWidth < requiredEnd ||
    tile.hashesHex.length !== tile.tileWidth * TRANSPARENCY_HEX_DIGEST_LENGTH
  ) {
    throw new Error(
      `Incomplete transparency tile (${coord.tileLevel}, ${coord.tileIndex}): need ${requiredEnd}, have ${tile.tileWidth}`,
    );
  }
  const levelHashes: Buffer[] = [];
  for (let index = offset; index < requiredEnd; index += 1) {
    const startHex = index * TRANSPARENCY_HEX_DIGEST_LENGTH;
    levelHashes.push(
      Buffer.from(
        tile.hashesHex.slice(
          startHex,
          startHex + TRANSPARENCY_HEX_DIGEST_LENGTH,
        ),
        "hex",
      ),
    );
  }
  const root = foldBinaryTreeHashes(levelHashes);
  subtreeCache.set(cacheKey, root);
  return root;
}

export function hashAlignedRangeFromTiles(
  range: TransparencyLeafRange,
  tilesByKey: ReadonlyMap<string, StoredTransparencyTile>,
  subtreeCache: Map<string, Buffer>,
): string {
  const refs = decomposeAlignedRange(range);
  const lastRef = refs[refs.length - 1];
  if (lastRef === undefined) {
    return RFC6962_EMPTY_TREE_HASH;
  }
  let acc = hashCompleteSubtreeFromTiles(lastRef, tilesByKey, subtreeCache);
  for (let index = refs.length - 2; index >= 0; index -= 1) {
    const ref = refs[index];
    if (ref === undefined) {
      continue;
    }
    const left = hashCompleteSubtreeFromTiles(ref, tilesByKey, subtreeCache);
    acc = rfc6962NodeHashBytes(left, acc);
  }
  return acc.toString("hex");
}

function buildProofFromRanges(
  ranges: readonly TransparencyLeafRange[],
  tilesByKey: ReadonlyMap<string, StoredTransparencyTile>,
): string[] {
  const subtreeCache = new Map<string, Buffer>();
  return ranges.map((range) =>
    hashAlignedRangeFromTiles(range, tilesByKey, subtreeCache),
  );
}

/** Minimal set of height-8 tiles needed to construct an inclusion proof. */
export function requiredTilesForInclusionProof(
  leafIndex: number,
  treeSize: number,
): readonly TransparencyTileCoordinate[] {
  return collectRequiredTiles(inclusionProofSubranges(leafIndex, treeSize));
}

/** Builds an RFC 9162 inclusion audit path from stored height-8 tiles. */
export function buildInclusionProofFromTiles(
  leafIndex: number,
  treeSize: number,
  tilesByKey: ReadonlyMap<string, StoredTransparencyTile>,
): string[] {
  return buildProofFromRanges(
    inclusionProofSubranges(leafIndex, treeSize),
    tilesByKey,
  );
}

/** Minimal set of height-8 tiles needed to construct a consistency proof. */
export function requiredTilesForConsistencyProof(
  firstTreeSize: number,
  secondTreeSize: number,
): readonly TransparencyTileCoordinate[] {
  return collectRequiredTiles(
    consistencyProofSubranges(firstTreeSize, secondTreeSize),
  );
}

/** Builds an RFC 9162 consistency proof from stored height-8 tiles. */
export function buildConsistencyProofFromTiles(
  firstTreeSize: number,
  secondTreeSize: number,
  tilesByKey: ReadonlyMap<string, StoredTransparencyTile>,
): string[] {
  return buildProofFromRanges(
    consistencyProofSubranges(firstTreeSize, secondTreeSize),
    tilesByKey,
  );
}
