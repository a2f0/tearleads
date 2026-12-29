import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { transparencyLogTiles } from "@tearleads/api-shared/schema";
import { and, eq, or } from "drizzle-orm";
import {
  type StoredTransparencyTile,
  type TransparencyTileCoordinate,
  tileCoordinateKey,
} from "./tileEngine";

/**
 * Loads the requested `(tileLevel, tileIndex)` height-8 Merkle tiles for
 * `logId` in one indexed query.
 */
export async function loadTransparencyTilesByCoordinates(
  executor: DatabaseSession,
  logId: string,
  coords: readonly TransparencyTileCoordinate[],
): Promise<Map<string, StoredTransparencyTile>> {
  const result = new Map<string, StoredTransparencyTile>();
  if (coords.length === 0) {
    return result;
  }
  const tileFilters = coords.map((coord) =>
    and(
      eq(transparencyLogTiles.tileLevel, coord.tileLevel),
      eq(transparencyLogTiles.tileIndex, coord.tileIndex),
    ),
  );
  const rows = await executor
    .select({
      hashesHex: transparencyLogTiles.hashesHex,
      tileIndex: transparencyLogTiles.tileIndex,
      tileLevel: transparencyLogTiles.tileLevel,
      tileWidth: transparencyLogTiles.tileWidth,
    })
    .from(transparencyLogTiles)
    .where(and(eq(transparencyLogTiles.logId, logId), or(...tileFilters)));

  for (const row of rows) {
    result.set(tileCoordinateKey(row), row);
  }
  return result;
}
