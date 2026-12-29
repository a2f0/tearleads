import { createHash } from "node:crypto";
import {
  type StoredTransparencyTile,
  TRANSPARENCY_MAX_TILE_LEVEL,
  TRANSPARENCY_TILE_HEIGHT,
  TRANSPARENCY_TILE_WIDTH,
  tileCoordinateKey,
} from "./tileEngine";

const INDEPENDENT_RFC6962_EMPTY_TREE_HASH = createHash("sha256").digest("hex");

/** Independent RFC 6962 interior node hash (`SHA-256(0x01 || left || right)`). */
function independentRfc6962NodeHashHex(
  leftHex: string,
  rightHex: string,
): string {
  return createHash("sha256")
    .update(Buffer.from([0x01]))
    .update(Buffer.from(leftHex, "hex"))
    .update(Buffer.from(rightHex, "hex"))
    .digest("hex");
}

/** RFC 6962 leaf hash: `SHA-256(0x00 || payload)`. */
export function rfc6962TestLeafHash(label: string): string {
  return createHash("sha256")
    .update(Buffer.from([0x00]))
    .update(label, "utf8")
    .digest("hex");
}

function largestPowerOfTwoLessThan(value: number): number {
  let power = 1;
  while (power * 2 < value) {
    power *= 2;
  }
  return power;
}

/** Direct recursive RFC 6962 Merkle tree root for test verification. */
export function referenceRfc6962Root(leafHashes: readonly string[]): string {
  if (leafHashes.length === 0) {
    return INDEPENDENT_RFC6962_EMPTY_TREE_HASH;
  }
  if (leafHashes.length === 1) {
    const only = leafHashes[0];
    if (only === undefined) {
      throw new Error("Expected single leaf hash");
    }
    return only;
  }
  const split = largestPowerOfTwoLessThan(leafHashes.length);
  return independentRfc6962NodeHashHex(
    referenceRfc6962Root(leafHashes.slice(0, split)),
    referenceRfc6962Root(leafHashes.slice(split)),
  );
}

function shiftOutTrailingZeros(fn: number, sn: number): [number, number] {
  let nextFn = fn;
  let nextSn = sn;
  while ((nextFn & 1) === 0 && nextFn !== 0) {
    nextFn >>= 1;
    nextSn >>= 1;
  }
  return [nextFn, nextSn];
}

/** Direct RFC 9162 inclusion verifier over RFC 6962 binary node hashing. */
export function verifyRfc6962InclusionProof(input: {
  readonly auditPath: readonly string[];
  readonly expectedRoot: string;
  readonly leafHash: string;
  readonly leafIndex: number;
  readonly treeSize: number;
}): boolean {
  if (
    input.treeSize < 1 ||
    input.leafIndex < 0 ||
    input.leafIndex >= input.treeSize
  ) {
    return false;
  }
  let fn = input.leafIndex;
  let sn = input.treeSize - 1;
  let hash = input.leafHash;
  for (const sibling of input.auditPath) {
    if (sn === 0) {
      return false;
    }
    if ((fn & 1) === 1 || fn === sn) {
      hash = independentRfc6962NodeHashHex(sibling, hash);
      [fn, sn] = shiftOutTrailingZeros(fn, sn);
    } else {
      hash = independentRfc6962NodeHashHex(hash, sibling);
    }
    fn >>= 1;
    sn >>= 1;
  }
  return sn === 0 && hash === input.expectedRoot;
}

function foldConsistencyPath(
  path: readonly string[],
  firstTreeSize: number,
  secondTreeSize: number,
): { readonly fr: string; readonly sr: string } | null {
  const firstNode = path[0];
  if (firstNode === undefined) {
    return null;
  }
  let fn = firstTreeSize - 1;
  let sn = secondTreeSize - 1;
  let fr = firstNode;
  let sr = firstNode;
  while ((fn & 1) === 1) {
    fn >>= 1;
    sn >>= 1;
  }
  for (let index = 1; index < path.length; index += 1) {
    const node = path[index];
    if (node === undefined || sn === 0) {
      return null;
    }
    if ((fn & 1) === 1 || fn === sn) {
      fr = independentRfc6962NodeHashHex(node, fr);
      sr = independentRfc6962NodeHashHex(node, sr);
      [fn, sn] = shiftOutTrailingZeros(fn, sn);
    } else {
      sr = independentRfc6962NodeHashHex(sr, node);
    }
    fn >>= 1;
    sn >>= 1;
  }
  return sn === 0 ? { fr, sr } : null;
}

/** Direct RFC 9162 consistency verifier over RFC 6962 binary node hashing. */
export function verifyRfc6962ConsistencyProof(input: {
  readonly firstRoot: string;
  readonly firstTreeSize: number;
  readonly nodeHashes: readonly string[];
  readonly secondRoot: string;
  readonly secondTreeSize: number;
}): boolean {
  const { firstTreeSize, secondTreeSize, nodeHashes } = input;
  if (firstTreeSize < 0 || firstTreeSize > secondTreeSize) {
    return false;
  }
  if (firstTreeSize === 0) {
    return (
      nodeHashes.length === 0 &&
      input.firstRoot === INDEPENDENT_RFC6962_EMPTY_TREE_HASH
    );
  }
  if (firstTreeSize === secondTreeSize) {
    return nodeHashes.length === 0 && input.firstRoot === input.secondRoot;
  }
  if (nodeHashes.length === 0) {
    return false;
  }
  const isPowerOfTwo = (firstTreeSize & (firstTreeSize - 1)) === 0;
  const path = isPowerOfTwo ? [input.firstRoot, ...nodeHashes] : nodeHashes;
  const folded = foldConsistencyPath(path, firstTreeSize, secondTreeSize);
  return (
    folded !== null &&
    folded.fr === input.firstRoot &&
    folded.sr === input.secondRoot
  );
}

function foldFullTileRoot(hashes: readonly string[]): string {
  let current = hashes;
  for (let step = 0; step < TRANSPARENCY_TILE_HEIGHT; step += 1) {
    const next: string[] = [];
    for (let pair = 0; pair < current.length; pair += 2) {
      const left = current[pair];
      const right = current[pair + 1];
      if (left === undefined || right === undefined) {
        throw new Error("Expected complete power-of-two tile width");
      }
      next.push(independentRfc6962NodeHashHex(left, right));
    }
    current = next;
  }
  const root = current[0];
  if (root === undefined) {
    throw new Error("Expected non-empty tile root");
  }
  return root;
}

function recordTileLevel(
  tiles: Map<string, StoredTransparencyTile>,
  tileLevel: number,
  levelHashes: readonly string[],
): string[] {
  const tileCount = Math.ceil(levelHashes.length / TRANSPARENCY_TILE_WIDTH);
  const nextLevelHashes: string[] = [];
  for (let tileIndex = 0; tileIndex < tileCount; tileIndex += 1) {
    const slice = levelHashes.slice(
      tileIndex * TRANSPARENCY_TILE_WIDTH,
      (tileIndex + 1) * TRANSPARENCY_TILE_WIDTH,
    );
    const tile: StoredTransparencyTile = {
      hashesHex: slice.join(""),
      tileIndex,
      tileLevel,
      tileWidth: slice.length,
    };
    tiles.set(tileCoordinateKey(tile), tile);
    if (slice.length === TRANSPARENCY_TILE_WIDTH) {
      nextLevelHashes.push(foldFullTileRoot(slice));
    }
  }
  return nextLevelHashes;
}

/**
 * Materializes all height-8 C2SP `tlog-tiles` rows (levels `0..=7`, widths
 * `1..=256`) for `leafHashes`.
 */
export function buildAllHeight8Tiles(
  leafHashes: readonly string[],
): Map<string, StoredTransparencyTile> {
  const tiles = new Map<string, StoredTransparencyTile>();
  let currentLevelHashes = [...leafHashes];
  for (
    let tileLevel = 0;
    tileLevel <= TRANSPARENCY_MAX_TILE_LEVEL && currentLevelHashes.length > 0;
    tileLevel += 1
  ) {
    currentLevelHashes = recordTileLevel(tiles, tileLevel, currentLevelHashes);
  }
  return tiles;
}
