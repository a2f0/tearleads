import {
  committedTileWidth,
  decomposeAlignedRange,
  foldBinaryTreeHashes,
  hashAlignedRangeFromTiles,
  RFC6962_EMPTY_TREE_HASH,
  type StoredTransparencyTile,
  TRANSPARENCY_HEX_DIGEST_LENGTH,
  TRANSPARENCY_MAX_TILE_LEVEL,
  TRANSPARENCY_TILE_HEIGHT,
  TRANSPARENCY_TILE_WIDTH,
  type TransparencyTileCoordinate,
  tileCoordinateKey,
  tileForCompleteSubtree,
} from "./tileEngine";

const LOWERCASE_HEX_DIGEST_REGEX = /^[0-9a-f]{64}$/u;
const TILE_WIDTH_BIGINT = BigInt(TRANSPARENCY_TILE_WIDTH);
const TILE_MASK_BIGINT = TILE_WIDTH_BIGINT - 1n;

export interface TileAppendResult {
  readonly newLogRoot: string;
  readonly newTreeSize: number;
  readonly updatedTiles: readonly StoredTransparencyTile[];
}

function assertAppendBounds(oldTreeSize: number, appendCount: number): number {
  if (!Number.isSafeInteger(oldTreeSize) || oldTreeSize < 0) {
    throw new RangeError(`Invalid transparency oldTreeSize: ${oldTreeSize}`);
  }
  if (!Number.isSafeInteger(appendCount) || appendCount < 1) {
    throw new RangeError(`Invalid transparency appendCount: ${appendCount}`);
  }
  const newTreeSize = oldTreeSize + appendCount;
  if (!Number.isSafeInteger(newTreeSize)) {
    throw new RangeError(
      "Transparency tree size exceeds Number.MAX_SAFE_INTEGER",
    );
  }
  return newTreeSize;
}

function foldFullTileHashesToParentHex(hashesHex: string): string {
  if (
    hashesHex.length !==
    TRANSPARENCY_TILE_WIDTH * TRANSPARENCY_HEX_DIGEST_LENGTH
  ) {
    throw new Error("Expected a full 256-entry tile to fold into parent level");
  }
  const leaves: Buffer[] = [];
  for (let index = 0; index < TRANSPARENCY_TILE_WIDTH; index += 1) {
    const start = index * TRANSPARENCY_HEX_DIGEST_LENGTH;
    leaves.push(
      Buffer.from(
        hashesHex.slice(start, start + TRANSPARENCY_HEX_DIGEST_LENGTH),
        "hex",
      ),
    );
  }
  return foldBinaryTreeHashes(leaves).toString("hex");
}

/**
 * Computes the exact RFC 6962 tree root for `treeSize` from stored height-8
 * tiles (`SHA-256("")` when `treeSize === 0`).
 */
export function computeTreeRootFromTiles(
  treeSize: number,
  tilesByKey: ReadonlyMap<string, StoredTransparencyTile>,
): string {
  if (!Number.isSafeInteger(treeSize) || treeSize < 0) {
    throw new RangeError(`Invalid transparency treeSize: ${treeSize}`);
  }
  if (treeSize === 0) {
    return RFC6962_EMPTY_TREE_HASH;
  }
  return hashAlignedRangeFromTiles(
    { hi: BigInt(treeSize), lo: 0n },
    tilesByKey,
    new Map(),
  );
}

/**
 * Minimal set of already-committed height-8 tiles (`<= 8` rows) that must be
 * loaded before calling `appendLeafHashesToTiles(oldTreeSize, ...)` to both
 * extend partial frontier tiles and compute the exact `newLogRoot`.
 */
export function requiredTilesForAppend(
  oldTreeSize: number,
  appendCount: number,
): readonly TransparencyTileCoordinate[] {
  const newTreeSize = assertAppendBounds(oldTreeSize, appendCount);
  const seen = new Map<string, TransparencyTileCoordinate>();
  const record = (coord: TransparencyTileCoordinate) => {
    const key = tileCoordinateKey(coord);
    if (!seen.has(key)) {
      seen.set(key, coord);
    }
  };

  for (
    let tileLevel = 0;
    tileLevel <= TRANSPARENCY_MAX_TILE_LEVEL;
    tileLevel += 1
  ) {
    const shift = BigInt(tileLevel * TRANSPARENCY_TILE_HEIGHT);
    const oldCount = BigInt(oldTreeSize) >> shift;
    const newCount = BigInt(newTreeSize) >> shift;
    if (newCount > oldCount && (oldCount & TILE_MASK_BIGINT) !== 0n) {
      record({
        tileIndex: Number(oldCount >> BigInt(TRANSPARENCY_TILE_HEIGHT)),
        tileLevel,
      });
    }
  }

  for (const ref of decomposeAlignedRange({
    hi: BigInt(newTreeSize),
    lo: 0n,
  })) {
    const { coord } = tileForCompleteSubtree(ref);
    if (committedTileWidth(oldTreeSize, coord.tileLevel, coord.tileIndex) > 0) {
      record(coord);
    }
  }

  return [...seen.values()];
}

function readExistingTilePrefix(
  existingTiles: ReadonlyMap<string, StoredTransparencyTile>,
  coord: TransparencyTileCoordinate,
  expectedWidth: number,
): string {
  if (expectedWidth === 0) {
    return "";
  }
  const existing = existingTiles.get(tileCoordinateKey(coord));
  if (
    existing === undefined ||
    existing.tileWidth !== expectedWidth ||
    existing.hashesHex.length !== expectedWidth * TRANSPARENCY_HEX_DIGEST_LENGTH
  ) {
    throw new Error(
      `Expected existing partial tile (${coord.tileLevel}, ${coord.tileIndex}) with width ${expectedWidth}`,
    );
  }
  return existing.hashesHex;
}

function appendEntriesToTileLevel(input: {
  readonly entries: readonly string[];
  readonly existingTiles: ReadonlyMap<string, StoredTransparencyTile>;
  readonly mergedTiles: Map<string, StoredTransparencyTile>;
  readonly oldTreeSize: number;
  readonly tileLevel: number;
  readonly updatedTiles: StoredTransparencyTile[];
}): string[] {
  const shift = BigInt(input.tileLevel * TRANSPARENCY_TILE_HEIGHT);
  let cursor = BigInt(input.oldTreeSize) >> shift;
  const nextLevelEntries: string[] = [];
  let readOffset = 0;

  while (readOffset < input.entries.length) {
    const tileIndexBig = cursor >> BigInt(TRANSPARENCY_TILE_HEIGHT);
    if (tileIndexBig > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RangeError(
        "Transparency tile index exceeds safe integer range",
      );
    }
    const coord: TransparencyTileCoordinate = {
      tileIndex: Number(tileIndexBig),
      tileLevel: input.tileLevel,
    };
    const inTileOffset = Number(cursor & TILE_MASK_BIGINT);
    const prefixHex = readExistingTilePrefix(
      input.existingTiles,
      coord,
      inTileOffset,
    );
    const take = Math.min(
      TRANSPARENCY_TILE_WIDTH - inTileOffset,
      input.entries.length - readOffset,
    );
    const hashesHex = `${prefixHex}${input.entries
      .slice(readOffset, readOffset + take)
      .join("")}`;
    const tileWidth = inTileOffset + take;
    const tile: StoredTransparencyTile = {
      hashesHex,
      tileIndex: coord.tileIndex,
      tileLevel: coord.tileLevel,
      tileWidth,
    };
    input.updatedTiles.push(tile);
    input.mergedTiles.set(tileCoordinateKey(coord), tile);

    if (tileWidth === TRANSPARENCY_TILE_WIDTH) {
      nextLevelEntries.push(foldFullTileHashesToParentHex(hashesHex));
    }

    readOffset += take;
    cursor += BigInt(take);
  }

  return nextLevelEntries;
}

/**
 * Incrementally appends `newLeafHashes` onto a tree of size `oldTreeSize`,
 * returning only the created/grown tiles (`updatedTiles`) and the new RFC 6962
 * root hash without rewriting any previously finalized tile.
 */
export function appendLeafHashesToTiles(
  oldTreeSize: number,
  existingTiles: ReadonlyMap<string, StoredTransparencyTile>,
  newLeafHashes: readonly string[],
): TileAppendResult {
  const newTreeSize = assertAppendBounds(oldTreeSize, newLeafHashes.length);
  for (const hash of newLeafHashes) {
    if (!LOWERCASE_HEX_DIGEST_REGEX.test(hash)) {
      throw new RangeError("Appended leaf hash must be 64-char lowercase hex");
    }
  }

  const mergedTiles = new Map<string, StoredTransparencyTile>(existingTiles);
  const updatedTiles: StoredTransparencyTile[] = [];
  let entriesToAppend: readonly string[] = newLeafHashes;
  let tileLevel = 0;

  while (entriesToAppend.length > 0) {
    if (tileLevel > TRANSPARENCY_MAX_TILE_LEVEL) {
      throw new RangeError(
        "Transparency tree depth exceeds height-8 tile levels",
      );
    }
    entriesToAppend = appendEntriesToTileLevel({
      entries: entriesToAppend,
      existingTiles,
      mergedTiles,
      oldTreeSize,
      tileLevel,
      updatedTiles,
    });
    tileLevel += 1;
  }

  const newLogRoot = computeTreeRootFromTiles(newTreeSize, mergedTiles);
  return { newLogRoot, newTreeSize, updatedTiles };
}
