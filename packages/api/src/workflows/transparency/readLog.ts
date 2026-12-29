import type { ApiDatabase } from "@tearleads/api-shared/postgres";
import {
  transparencyLogEntries,
  transparencyLogs,
  transparencyLogTiles,
} from "@tearleads/api-shared/schema";
import {
  MAX_TRANSPARENCY_ENTRIES_LIMIT,
  type TransparencyConsistencyProofResponse,
  type TransparencyInclusionProofResponse,
  type TransparencyLogCheckpointResponse,
  type TransparencyMonitorEntriesResponse,
  type TransparencyMonitorEntryResponse,
  type TransparencyTileResponse,
} from "@tearleads/validators/response";
import { and, asc, eq, gte, lt, or } from "drizzle-orm";
import { OrganizationManagerError } from "../organizations/errors";
import { resolveTransparencyMonitorScope } from "./monitorAccess";
import {
  buildConsistencyProofFromTiles,
  buildInclusionProofFromTiles,
  committedTileWidth,
  requiredTilesForConsistencyProof,
  requiredTilesForInclusionProof,
  type StoredTransparencyTile,
  sliceTileHashesHex,
  type TransparencyTileCoordinate,
  tileCoordinateKey,
} from "./tileEngine";

const DEFAULT_TRANSPARENCY_ENTRIES_LIMIT = 64;

export class TransparencyLogError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 500,
  ) {
    super(message);
    this.name = "TransparencyLogError";
  }
}

async function loadReadableLog(db: ApiDatabase, logId: string) {
  const [row] = await db
    .select()
    .from(transparencyLogs)
    .where(eq(transparencyLogs.logId, logId))
    .limit(1);
  if (!row || row.status === "draft" || row.status === "aborted") {
    throw new TransparencyLogError("Transparency log not found", 404);
  }
  return { ...row, status: row.status };
}

async function loadTilesByCoordinates(
  db: ApiDatabase,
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
  const rows = await db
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

export async function runGetTransparencyCheckpointWorkflow(
  db: ApiDatabase,
  logId: string,
): Promise<TransparencyLogCheckpointResponse> {
  const log = await loadReadableLog(db, logId);
  return {
    c2spLogVkey: log.c2spLogVkey,
    genesisLogRoot: log.genesisLogRoot,
    genesisTreeSize: log.genesisTreeSize,
    logId: log.logId,
    logKeyFingerprint: log.logKeyFingerprint,
    sequencedTreeSize: log.sequencedTreeSize,
    signedCheckpoint: log.signedCheckpoint
      ? {
          ...log.signedCheckpoint,
          witnessCosignatures: [...log.signedCheckpoint.witnessCosignatures],
        }
      : null,
    signedTreeSize: log.signedTreeSize,
    sourceCheckpoint: log.sourceCheckpoint ?? null,
    status: log.status,
    witnessedAt: log.witnessedAt ? log.witnessedAt.toISOString() : null,
    witnessedCheckpoint: log.witnessedCheckpoint
      ? {
          ...log.witnessedCheckpoint,
          witnessCosignatures: [...log.witnessedCheckpoint.witnessCosignatures],
        }
      : null,
    witnessedTreeSize: log.witnessedTreeSize,
  };
}

export interface GetTransparencyTileInput {
  readonly logId: string;
  readonly tileIndex: number;
  readonly tileLevel: number;
  readonly width?: number | undefined;
}

export interface GetTransparencyInclusionProofInput {
  readonly leafHash?: string | undefined;
  readonly leafIndex?: number | undefined;
  readonly logId: string;
  readonly treeSize: number;
}

export interface GetTransparencyConsistencyProofInput {
  readonly first: number;
  readonly logId: string;
  readonly second: number;
}

export interface ListTransparencyEntriesInput {
  readonly callerUserId: string;
  readonly limit?: number | undefined;
  readonly logId: string;
  readonly start?: number | undefined;
}

export async function runGetTransparencyTileWorkflow(
  db: ApiDatabase,
  input: GetTransparencyTileInput,
): Promise<TransparencyTileResponse> {
  const log = await loadReadableLog(db, input.logId);
  const maxWidth = committedTileWidth(
    log.signedTreeSize,
    input.tileLevel,
    input.tileIndex,
  );
  if (maxWidth === 0) {
    throw new TransparencyLogError("Transparency tile not found", 404);
  }
  const effectiveWidth = input.width ?? maxWidth;
  if (effectiveWidth > maxWidth) {
    throw new TransparencyLogError(
      "Transparency tile width not committed",
      404,
    );
  }

  const [tile] = await db
    .select({
      hashesHex: transparencyLogTiles.hashesHex,
      tileIndex: transparencyLogTiles.tileIndex,
      tileLevel: transparencyLogTiles.tileLevel,
      tileWidth: transparencyLogTiles.tileWidth,
    })
    .from(transparencyLogTiles)
    .where(
      and(
        eq(transparencyLogTiles.logId, log.logId),
        eq(transparencyLogTiles.tileLevel, input.tileLevel),
        eq(transparencyLogTiles.tileIndex, input.tileIndex),
      ),
    )
    .limit(1);

  if (!tile || tile.tileWidth < effectiveWidth) {
    throw new TransparencyLogError(
      "Committed transparency tile is missing or incomplete",
      500,
    );
  }

  return {
    hashesHex: sliceTileHashesHex(tile, effectiveWidth),
    logId: log.logId,
    tileIndex: tile.tileIndex,
    tileLevel: tile.tileLevel,
    tileWidth: effectiveWidth,
  };
}

export async function runGetTransparencyInclusionProofWorkflow(
  db: ApiDatabase,
  input: GetTransparencyInclusionProofInput,
): Promise<TransparencyInclusionProofResponse> {
  const log = await loadReadableLog(db, input.logId);
  if (input.treeSize > log.signedTreeSize) {
    throw new TransparencyLogError(
      "Requested tree size exceeds signed transparency log frontier",
      404,
    );
  }

  let leafIndex: number;
  let leafHash: string;
  if (input.leafHash !== undefined) {
    const [entry] = await db
      .select({
        leafHash: transparencyLogEntries.leafHash,
        leafIndex: transparencyLogEntries.leafIndex,
      })
      .from(transparencyLogEntries)
      .where(
        and(
          eq(transparencyLogEntries.logId, log.logId),
          eq(transparencyLogEntries.leafHash, input.leafHash),
        ),
      )
      .limit(1);
    if (!entry || entry.leafIndex >= input.treeSize) {
      throw new TransparencyLogError(
        "Transparency leaf not found in requested tree size",
        404,
      );
    }
    leafIndex = entry.leafIndex;
    leafHash = entry.leafHash;
  } else {
    if (input.leafIndex === undefined || input.leafIndex >= input.treeSize) {
      throw new TransparencyLogError(
        "Transparency leaf index out of bounds",
        400,
      );
    }
    const [entry] = await db
      .select({
        leafHash: transparencyLogEntries.leafHash,
        leafIndex: transparencyLogEntries.leafIndex,
      })
      .from(transparencyLogEntries)
      .where(
        and(
          eq(transparencyLogEntries.logId, log.logId),
          eq(transparencyLogEntries.leafIndex, input.leafIndex),
        ),
      )
      .limit(1);
    if (!entry) {
      throw new TransparencyLogError(
        "Committed transparency log entry is missing",
        500,
      );
    }
    leafIndex = entry.leafIndex;
    leafHash = entry.leafHash;
  }

  const requiredCoords = requiredTilesForInclusionProof(
    leafIndex,
    input.treeSize,
  );
  const tiles = await loadTilesByCoordinates(db, log.logId, requiredCoords);
  let auditPath: string[];
  try {
    auditPath = buildInclusionProofFromTiles(leafIndex, input.treeSize, tiles);
  } catch {
    throw new TransparencyLogError(
      "Committed transparency tiles are incomplete for inclusion proof",
      500,
    );
  }

  return {
    auditPath,
    leafHash,
    leafIndex,
    logId: log.logId,
    treeSize: input.treeSize,
  };
}

export async function runGetTransparencyConsistencyProofWorkflow(
  db: ApiDatabase,
  input: GetTransparencyConsistencyProofInput,
): Promise<TransparencyConsistencyProofResponse> {
  const log = await loadReadableLog(db, input.logId);
  if (input.second > log.signedTreeSize) {
    throw new TransparencyLogError(
      "Requested tree size exceeds signed transparency log frontier",
      404,
    );
  }

  const requiredCoords = requiredTilesForConsistencyProof(
    input.first,
    input.second,
  );
  const tiles = await loadTilesByCoordinates(db, log.logId, requiredCoords);
  let nodeHashes: string[];
  try {
    nodeHashes = buildConsistencyProofFromTiles(
      input.first,
      input.second,
      tiles,
    );
  } catch {
    throw new TransparencyLogError(
      "Committed transparency tiles are incomplete for consistency proof",
      500,
    );
  }

  return {
    firstTreeSize: input.first,
    logId: log.logId,
    nodeHashes,
    secondTreeSize: input.second,
  };
}

type StoredTransparencyEntryRow = typeof transparencyLogEntries.$inferSelect;

function collectContiguousPageSubjects(
  rows: readonly StoredTransparencyEntryRow[],
  startIndex: number,
  expectedCount: number,
): {
  readonly pageOrganizationIds: Set<string>;
  readonly pageUserIds: Set<string>;
} {
  if (rows.length !== expectedCount) {
    throw new TransparencyLogError(
      "Committed transparency log entries are non-contiguous",
      500,
    );
  }
  const pageOrganizationIds = new Set<string>();
  const pageUserIds = new Set<string>();
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index];
    if (!row || row.leafIndex !== startIndex + index) {
      throw new TransparencyLogError(
        "Committed transparency log entries are non-contiguous",
        500,
      );
    }
    if (row.organizationId !== null) {
      pageOrganizationIds.add(row.organizationId);
    }
    if (row.userId !== null) {
      pageUserIds.add(row.userId);
    }
  }
  return { pageOrganizationIds, pageUserIds };
}

function projectMonitorEntry(
  row: StoredTransparencyEntryRow,
  authorizedOrganizationIds: ReadonlySet<string>,
  authorizedUserIds: ReadonlySet<string>,
): TransparencyMonitorEntryResponse {
  const isAuthorized =
    (row.organizationId !== null &&
      authorizedOrganizationIds.has(row.organizationId)) ||
    (row.userId !== null && authorizedUserIds.has(row.userId));
  if (!isAuthorized) {
    return {
      leafHash: row.leafHash,
      leafIndex: row.leafIndex,
      visible: false,
    };
  }
  return {
    canonicalLeafJson: row.canonicalLeafJson,
    isTerminal: row.isTerminal,
    leafHash: row.leafHash,
    leafIndex: row.leafIndex,
    leafKind: row.leafKind,
    lineageHash: row.lineageHash,
    objectKey: row.objectKey,
    prevHash: row.prevHash,
    sequencedAt: row.sequencedAt.toISOString(),
    visible: true,
  };
}

export async function runListTransparencyEntriesWorkflow(
  db: ApiDatabase,
  input: ListTransparencyEntriesInput,
): Promise<TransparencyMonitorEntriesResponse> {
  const log = await loadReadableLog(db, input.logId);
  const startIndex = input.start ?? 0;
  const limit = Math.min(
    input.limit ?? DEFAULT_TRANSPARENCY_ENTRIES_LIMIT,
    MAX_TRANSPARENCY_ENTRIES_LIMIT,
  );
  const treeSize = log.signedTreeSize;

  if (startIndex >= treeSize) {
    return {
      entries: [],
      hasMore: false,
      logId: log.logId,
      nextStartIndex: null,
      startIndex,
      treeSize,
      twoFactorWithheldOrganizationIds: [],
    };
  }

  const endExclusive = Math.min(treeSize, startIndex + limit);
  const rows = await db
    .select()
    .from(transparencyLogEntries)
    .where(
      and(
        eq(transparencyLogEntries.logId, log.logId),
        gte(transparencyLogEntries.leafIndex, startIndex),
        lt(transparencyLogEntries.leafIndex, endExclusive),
      ),
    )
    .orderBy(asc(transparencyLogEntries.leafIndex));

  const { pageOrganizationIds, pageUserIds } = collectContiguousPageSubjects(
    rows,
    startIndex,
    endExclusive - startIndex,
  );
  let scope: Awaited<ReturnType<typeof resolveTransparencyMonitorScope>>;
  try {
    scope = await db.transaction(
      (tx) =>
        resolveTransparencyMonitorScope({
          callerUserId: input.callerUserId,
          executor: tx,
          pageOrganizationIds,
          pageUserIds,
        }),
      { accessMode: "read only", isolationLevel: "repeatable read" },
    );
  } catch (error) {
    if (error instanceof OrganizationManagerError && error.status === 409) {
      throw new TransparencyLogError(error.message, 409);
    }
    throw error;
  }

  const hasMore = endExclusive < treeSize;
  return {
    entries: rows.map((row) =>
      projectMonitorEntry(
        row,
        scope.authorizedOrganizationIds,
        scope.authorizedUserIds,
      ),
    ),
    hasMore,
    logId: log.logId,
    nextStartIndex: hasMore ? endExclusive : null,
    startIndex,
    treeSize,
    twoFactorWithheldOrganizationIds: [
      ...scope.twoFactorWithheldOrganizationIds,
    ],
  };
}
